import type { Bar, Instrument, SetupId, Side } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import type { NewsFeed } from '@/lib/context/news';
import type { EventCalendar } from '@/lib/context/events';
import { NullNewsFeed } from '@/lib/context/news';
import { StaticEventCalendar } from '@/lib/context/events';
import { computeFeatures, MIN_BARS_FOR_SIGNALS } from '@/lib/signals/features';
import { runSetups } from '@/lib/signals/setups';
import { buildContext } from '@/lib/context/buildContext';
import { emptyMemory, evaluate, noteEscalation, type RuleEngineMemory } from '@/lib/rules/engine';
import { enforceRisk } from '@/lib/risk/limits';
import { AlwaysAcceptClient, type ReasoningClient } from '@/lib/llm/client';
import { etTimeOnSameDay, sessionDateKey } from '@/lib/time';
import { simulateTrade, type TradeOutcome } from './simulate';
import type { DailyCounters } from '@/lib/types';

/**
 * Phase 8 — replay history through the SAME signal, rule and risk engine the live tick uses.
 *
 * This is the gate, not a demo. A setup that has not produced positive expectancy here does not
 * belong in the UI, no matter how good its logic reads. The harness deliberately keeps every live
 * constraint in force during replay (session gate, daily loss budget, max trades, cooldown,
 * one-per-ticker), because a backtest that quietly relaxes the risk layer measures a system nobody
 * is going to trade.
 */

export interface BacktestInput {
  /** Full 1-minute history for the traded symbol plus the regime symbols. */
  bars: Record<string, Bar[]>;
  instrument: Instrument;
  risk: RiskConfig;
  /** Historical news snapshot, if available. Defaults to "no news", which the report states. */
  news?: NewsFeed;
  calendar?: EventCalendar;
  /**
   * Reasoning client. Defaults to the deterministic accept-all stub: this measures the ENGINE's
   * edge and gives an upper bound on trade count, since a live Claude declining marginal setups can
   * only trade less.
   */
  llm?: ReasoningClient;
  /** Override the instrument's R target, to test e.g. 2R vs 3R on an index ETF. */
  targetR?: number;
}

export interface BacktestTrade {
  id: string;
  sessionDate: string;
  setup: SetupId;
  side: Side;
  triggeredAt: number;
  entry: number;
  stop: number;
  target: number;
  targetR: number;
  shares: number;
  outcome: TradeOutcome;
  rMultiple: number;
  /** R the same trade would have made with no scale-out (all-or-nothing at target). */
  rMultipleNoScaleOut: number;
  scaledOut: boolean;
  maeR: number;
  mfeR: number;
  barsHeld: number;
  regime: string;
}

export interface SetupStats {
  setup: SetupId | 'ALL';
  trades: number;
  /** Fraction of trades whose runner reached the full R target. */
  targetHitRate: number;
  /** Fraction with a positive net R. */
  winRate: number;
  avgR: number;
  /** Same as avgR — kept as its own field because "expectancy per trade" is the number that matters. */
  expectancyR: number;
  totalR: number;
  maxDrawdownR: number;
  avgMaeR: number;
  avgMfeR: number;
  scaleOutReachedRate: number;
  /** Total R the same trades would have produced with no scale-out plan. */
  totalRNoScaleOut: number;
  /** True when this setup has earned a place in the live UI. */
  approved: boolean;
  approvalNotes: string[];
}

export interface BacktestReport {
  symbol: string;
  instrumentType: string;
  targetR: number;
  sessions: number;
  from: number;
  to: number;
  newsSource: string;
  llmModel: string;
  trades: BacktestTrade[];
  perSetup: SetupStats[];
  overall: SetupStats;
  riskConfig: RiskConfig;
}

/** A setup needs at least this many trades before its statistics mean anything. */
export const MIN_SAMPLE = 20;

export async function runBacktest(input: BacktestInput): Promise<BacktestReport> {
  const instrument = input.targetR ? { ...input.instrument, targetR: input.targetR } : input.instrument;
  const symbol = instrument.symbol;
  const risk = input.risk;
  const news = input.news ?? new NullNewsFeed();
  const calendar = input.calendar ?? new StaticEventCalendar([]);
  const llm = input.llm ?? new AlwaysAcceptClient();

  const bars = input.bars[symbol] ?? [];
  if (bars.length === 0) throw new Error(`no bars supplied for ${symbol}`);

  const trades: BacktestTrade[] = [];
  const sessions = new Set<string>();

  let sessionDate = '';
  let counters = emptyCounters('');
  let memory: RuleEngineMemory = emptyMemory();
  /** Epoch ms until which the ticker is considered "in a position". */
  let occupiedUntil = 0;

  for (let i = MIN_BARS_FOR_SIGNALS; i < bars.length - 1; i += 1) {
    const bar = bars[i] as Bar;
    const now = bar.t + 60_000; // decisions are made at the bar close
    const date = sessionDateKey(bar.t);
    sessions.add(date);

    if (date !== sessionDate) {
      sessionDate = date;
      counters = emptyCounters(date);
      memory = emptyMemory();
      occupiedUntil = 0;
    }

    const window = bars.slice(0, i + 1);
    const features = computeFeatures(symbol, window);
    if (!features) continue;

    const signals = runSetups(features);
    if (signals.length === 0) continue;

    const context = await buildContext({
      symbol,
      now,
      regimeBars: {
        spy: sliceTo(input.bars.SPY, now),
        qqq: sliceTo(input.bars.QQQ, now),
        xlk: sliceTo(input.bars.XLK, now),
        vix: null,
      },
      news,
      calendar,
      guard: { blackoutMin: risk.eventBlackoutMin, earningsBlackoutDays: risk.earningsBlackoutDays },
    });

    const decision = evaluate({
      now,
      instrument,
      features,
      signals,
      context,
      counters,
      risk,
      memory: { ...memory, openSymbols: now < occupiedUntil ? [symbol] : [] },
    });
    if (!decision.escalate || !decision.signal || !decision.proposal) continue;

    const reasoning = await llm.reason({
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
    memory = noteEscalation(memory, decision.signal, now);
    if (enforcement.ticket.action === 'STAND_ASIDE') continue;

    const ticket = enforcement.ticket;
    const side = decision.signal.side;
    const flattenAt = etTimeOnSameDay(bar.t, 15, 55);
    const forward = bars.slice(i + 1);

    const withScaleOut = simulateTrade({
      bars: forward,
      side,
      entry: ticket.entry,
      stop: ticket.stop,
      target: ticket.target,
      scaleOut: ticket.scale_out,
      flattenAt,
      costPerShare: risk.costPerShare,
    });
    const withoutScaleOut = simulateTrade({
      bars: forward,
      side,
      entry: ticket.entry,
      stop: ticket.stop,
      target: ticket.target,
      scaleOut: [],
      flattenAt,
      costPerShare: risk.costPerShare,
    });

    trades.push({
      id: `${symbol}-${decision.signal.setup}-${now}`,
      sessionDate: date,
      setup: decision.signal.setup,
      side,
      triggeredAt: now,
      entry: ticket.entry,
      stop: ticket.stop,
      target: ticket.target,
      targetR: instrument.targetR,
      shares: ticket.size_shares,
      outcome: withScaleOut.outcome,
      rMultiple: withScaleOut.rMultiple,
      rMultipleNoScaleOut: withoutScaleOut.rMultiple,
      scaledOut: withScaleOut.scaledOut,
      maeR: withScaleOut.maeR,
      mfeR: withScaleOut.mfeR,
      barsHeld: withScaleOut.barsHeld,
      regime: context.regime.regime,
    });

    // Feed the result back into the day's risk counters, exactly as the live tick would.
    const oneR = Math.abs(ticket.entry - ticket.stop);
    const dollars = withScaleOut.rMultiple * oneR * ticket.size_shares;
    counters = {
      ...counters,
      tradesRecommended: counters.tradesRecommended + 1,
      realizedR: counters.realizedR + withScaleOut.rMultiple,
      realizedLoss: counters.realizedLoss + (dollars < 0 ? Math.abs(dollars) : 0),
    };
    occupiedUntil = withScaleOut.exitT ?? now + 60 * 60_000;
  }

  const setupIds: SetupId[] = ['opening_range_breakout', 'vwap_reclaim', 'ema_pullback_continuation'];
  const first = bars[0] as Bar;
  const last = bars[bars.length - 1] as Bar;

  return {
    symbol,
    instrumentType: instrument.type,
    targetR: instrument.targetR,
    sessions: sessions.size,
    from: first.t,
    to: last.t,
    newsSource: news.name,
    llmModel: llm.model,
    trades,
    perSetup: setupIds.map((setup) => summarize(setup, trades.filter((t) => t.setup === setup), instrument.targetR)),
    overall: summarize('ALL', trades, instrument.targetR),
    riskConfig: risk,
  };
}

function sliceTo(bars: Bar[] | undefined, now: number): Bar[] {
  if (!bars) return [];
  return bars.filter((bar) => bar.t + 60_000 <= now);
}

function emptyCounters(sessionDate: string): DailyCounters {
  return {
    sessionDate,
    tradesRecommended: 0,
    realizedR: 0,
    realizedLoss: 0,
    llmCalls: 0,
    blockedReason: null,
  };
}

export function summarize(setup: SetupId | 'ALL', trades: BacktestTrade[], targetR: number): SetupStats {
  const n = trades.length;
  if (n === 0) {
    return {
      setup,
      trades: 0,
      targetHitRate: 0,
      winRate: 0,
      avgR: 0,
      expectancyR: 0,
      totalR: 0,
      maxDrawdownR: 0,
      avgMaeR: 0,
      avgMfeR: 0,
      scaleOutReachedRate: 0,
      totalRNoScaleOut: 0,
      approved: false,
      approvalNotes: ['no trades in the sample'],
    };
  }

  const totalR = sum(trades.map((t) => t.rMultiple));
  const avgR = totalR / n;
  const targetHits = trades.filter((t) => t.outcome === 'target').length;
  const wins = trades.filter((t) => t.rMultiple > 0).length;

  let peak = 0;
  let equity = 0;
  let maxDrawdown = 0;
  for (const trade of trades) {
    equity += trade.rMultiple;
    peak = Math.max(peak, equity);
    maxDrawdown = Math.max(maxDrawdown, peak - equity);
  }

  const notes: string[] = [];
  if (n < MIN_SAMPLE) notes.push(`sample of ${n} is below the ${MIN_SAMPLE}-trade minimum`);
  if (avgR <= 0) notes.push(`expectancy ${avgR.toFixed(3)}R is not positive`);
  const approved = n >= MIN_SAMPLE && avgR > 0;
  if (approved) notes.push(`positive expectancy at ${targetR}R over ${n} trades`);

  return {
    setup,
    trades: n,
    targetHitRate: round3(targetHits / n),
    winRate: round3(wins / n),
    avgR: round3(avgR),
    expectancyR: round3(avgR),
    totalR: round3(totalR),
    maxDrawdownR: round3(maxDrawdown),
    avgMaeR: round3(sum(trades.map((t) => t.maeR)) / n),
    avgMfeR: round3(sum(trades.map((t) => t.mfeR)) / n),
    scaleOutReachedRate: round3(trades.filter((t) => t.scaledOut).length / n),
    totalRNoScaleOut: round3(sum(trades.map((t) => t.rMultipleNoScaleOut))),
    approved,
    approvalNotes: notes,
  };
}

function sum(values: number[]): number {
  return values.reduce((a, b) => a + b, 0);
}

function round3(n: number): number {
  return Number(n.toFixed(3));
}
