import type { Bar, Instrument, MarketContext, Recommendation } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import type { MarketData } from '@/lib/marketdata/types';
import type { NewsFeed } from '@/lib/context/news';
import type { EventCalendar } from '@/lib/context/events';
import type { ReasoningClient } from '@/lib/llm/client';
import type { Store, StoreSnapshot } from '@/lib/store';
import { appendLog, freshSnapshot } from '@/lib/store';
import { REGIME_SYMBOLS } from '@/lib/config/instruments';
import { BarBuffer } from '@/lib/marketdata/buffer';
import { computeFeatures } from '@/lib/signals/features';
import { runSetups } from '@/lib/signals/setups';
import { buildContext } from '@/lib/context/buildContext';
import { evaluate, noteEscalation, releaseSymbol } from '@/lib/rules/engine';
import { enforceRisk, sessionGate } from '@/lib/risk/limits';
import { isTerminal, updateRecommendation } from '@/lib/recommendations/lifecycle';
import { etTimeOnSameDay, sessionDateKey } from '@/lib/time';

/**
 * One monitor tick: pull bars -> compute signals -> build context -> check rules -> (on trigger)
 * ask Claude -> enforce risk -> persist.
 *
 * This is the whole engine, and it is deliberately transport-agnostic: the 1-minute cron route
 * calls it, the always-on worker would call it on each bar close, and the backtest calls the same
 * pieces in the same order. There is no other path that can produce a recommendation.
 */

export interface TickDeps {
  now: number;
  marketData: MarketData;
  news: NewsFeed;
  calendar: EventCalendar;
  llm: ReasoningClient;
  store: Store;
  risk: RiskConfig;
  watchlist: Instrument[];
  /** Optional externally supplied VIX level. */
  vix?: number | null;
  /** How many bars to pull per symbol. Needs to cover EMA(50)+ warm-up plus a prior-session tail. */
  lookbackBars?: number;
}

export interface TickResult {
  sessionDate: string;
  status: string;
  evaluated: string[];
  signals: number;
  escalated: number;
  created: string[];
  standAsides: number;
  rejections: string[];
  updated: number;
  errors: string[];
}

export async function runTick(deps: TickDeps): Promise<TickResult> {
  const { now, risk, store } = deps;
  const sessionDate = sessionDateKey(now);
  const lookback = deps.lookbackBars ?? 400;
  const flattenAt = etTimeOnSameDay(now, 15, 55);

  let snapshot = await store.load(sessionDate);
  if (snapshot.sessionDate !== sessionDate) snapshot = freshSnapshot(sessionDate);

  const result: TickResult = {
    sessionDate,
    status: 'ACTIVE',
    evaluated: [],
    signals: 0,
    escalated: 0,
    created: [],
    standAsides: 0,
    rejections: [],
    updated: 0,
    errors: [],
  };

  // --- 1. Refresh bars for the watchlist and the regime symbols.
  const buffer = new BarBuffer(lookback);
  const symbols = [...new Set([...deps.watchlist.map((i) => i.symbol), ...REGIME_SYMBOLS])];
  await Promise.all(
    symbols.map(async (symbol) => {
      try {
        const bars = await deps.marketData.getBars({ symbol, limit: lookback });
        buffer.appendMany(symbol, bars);
      } catch (error) {
        result.errors.push(`${symbol}: ${(error as Error).message}`);
      }
    }),
  );

  const regimeBars = {
    spy: buffer.bars('SPY'),
    qqq: buffer.bars('QQQ'),
    xlk: buffer.bars('XLK'),
    vix: deps.vix ?? null,
  };

  // --- 2. Re-derive the state of every live recommendation before considering new ones.
  const updatedRecommendations: Recommendation[] = [];
  let counters = { ...snapshot.counters };
  let memory = snapshot.memory;

  for (const recommendation of snapshot.recommendations) {
    const bars = buffer.bars(recommendation.symbol);
    const update = updateRecommendation(recommendation, bars, now, risk, flattenAt);
    if (update.recommendation.validity !== recommendation.validity) result.updated += 1;
    if (update.closed) {
      counters = {
        ...counters,
        realizedLoss: counters.realizedLoss + update.lossDelta,
        realizedR: Number((counters.realizedR + update.rDelta).toFixed(3)),
      };
      memory = releaseSymbol(memory, recommendation.symbol);
    }
    updatedRecommendations.push(update.recommendation);
  }

  const gate = sessionGate(now, counters, risk);
  result.status = gate.status;
  counters = { ...counters, blockedReason: gate.allowed ? null : gate.reasons.join('; ') };

  // --- 3. Look for new candidates, one instrument at a time.
  for (const instrument of deps.watchlist) {
    const bars = buffer.bars(instrument.symbol);
    const features = computeFeatures(instrument.symbol, bars);
    if (!features) continue;
    result.evaluated.push(instrument.symbol);

    const signals = runSetups(features);
    result.signals += signals.length;

    let context: MarketContext;
    try {
      context = await buildContext({
        symbol: instrument.symbol,
        now,
        regimeBars,
        news: deps.news,
        calendar: deps.calendar,
        guard: { blackoutMin: risk.eventBlackoutMin, earningsBlackoutDays: risk.earningsBlackoutDays },
      });
    } catch (error) {
      // A dead news feed must not silently turn into "no news, all clear".
      result.errors.push(`context ${instrument.symbol}: ${(error as Error).message}`);
      continue;
    }

    const openSymbols = updatedRecommendations
      .filter((r) => !isTerminal(r.validity) && r.userState !== 'DISMISSED')
      .map((r) => r.symbol);
    const decision = evaluate({
      now,
      instrument,
      features,
      signals,
      context,
      counters,
      risk,
      memory: { ...memory, openSymbols: [...new Set([...memory.openSymbols, ...openSymbols])] },
    });
    result.rejections.push(...decision.rejections);

    if (!decision.escalate || !decision.signal || !decision.proposal) continue;
    result.escalated += 1;

    const reasoning = await deps.llm.reason({
      instrument,
      signal: decision.signal,
      proposal: decision.proposal,
      context,
      features,
      risk,
      now,
    });
    counters = { ...counters, llmCalls: counters.llmCalls + 1 };

    const enforcement = enforceRisk(reasoning.ticket, decision.proposal, instrument, risk, counters);
    if (enforcement.ticket.action === 'STAND_ASIDE') {
      result.standAsides += 1;
      snapshot = appendLog(snapshot, {
        t: now,
        kind: 'block',
        symbol: instrument.symbol,
        message: enforcement.rejection ?? enforcement.ticket.rationale,
        detail: { setup: decision.signal.setup, adjustments: enforcement.adjustments },
      });
      // The cooldown applies to the attempt, not just the recommendation: a stand-aside on this bar
      // does not deserve a fresh LLM call on the next one.
      memory = noteEscalation(releaseSymbol(memory, instrument.symbol), decision.signal, now);
      continue;
    }

    const recommendation: Recommendation = {
      id: `${instrument.symbol}-${decision.signal.setup}-${now}`,
      createdAt: now,
      sessionDate,
      symbol: instrument.symbol,
      setup: decision.signal.setup,
      ticket: enforcement.ticket,
      validity: 'ENTRY_IN_RANGE',
      userState: 'NEW',
      expiresAt: now + risk.recommendationTtlMin * 60_000,
      signals: [decision.signal],
      regime: context.regime.regime,
      headlineIds: context.headlines.map((h) => h.id),
      eventLabels: context.events.map((e) => e.label),
      adjustments: enforcement.adjustments,
      dollarRisk: enforcement.dollarRisk,
      dollarReward: enforcement.dollarReward,
      chart: chartWindow(bars),
    };

    updatedRecommendations.push(recommendation);
    counters = { ...counters, tradesRecommended: counters.tradesRecommended + 1 };
    memory = noteEscalation(memory, decision.signal, now);
    result.created.push(recommendation.id);

    snapshot = appendLog(snapshot, {
      t: now,
      kind: 'recommendation',
      symbol: instrument.symbol,
      message: `${enforcement.ticket.action} ${instrument.symbol} ${enforcement.ticket.size_shares} @ ${enforcement.ticket.entry} stop ${enforcement.ticket.stop} target ${enforcement.ticket.target}`,
      detail: {
        setup: decision.signal.setup,
        rr: enforcement.ticket.rr_ratio,
        model: reasoning.model,
        attempts: reasoning.attempts,
        latencyMs: reasoning.latencyMs,
        adjustments: enforcement.adjustments,
      },
    });
  }

  await store.save({
    ...snapshot,
    sessionDate,
    counters,
    memory,
    recommendations: updatedRecommendations,
  });

  return result;
}

/** Last 60 bars, for the card's mini chart. Enough context to see the setup, small enough to store. */
function chartWindow(bars: Bar[]): Bar[] {
  return bars.slice(Math.max(0, bars.length - 60));
}

export type { StoreSnapshot };
