import 'server-only';
import type { Bar, EventFlag, Headline, Recommendation, RegimeSnapshot, SessionState } from '@/lib/types';
import type { Services } from './services';
import { REGIME_SYMBOLS } from '@/lib/config/instruments';
import { BarBuffer } from '@/lib/marketdata/buffer';
import { computeFeatures } from '@/lib/signals/features';
import { runSetups } from '@/lib/signals/setups';
import { buildContext } from '@/lib/context/buildContext';
import { sessionGate } from '@/lib/risk/limits';
import { approvalSummary, isSetupApproved } from '@/lib/backtest/gate';
import { sessionDateKey, minutesToClose } from '@/lib/time';

/**
 * Everything the dashboard renders, assembled server-side in one pass.
 *
 * The UI is a pure view over this payload: no client component ever talks to a provider, holds a
 * key, or re-derives a risk number.
 */

export interface WatchlistTile {
  symbol: string;
  name: string;
  type: string;
  last: number | null;
  changePct: number | null;
  relVol: number | null;
  /** Dollars above (+) or below (-) session VWAP. */
  vwapDistance: number | null;
  /** Dollars to the nearer edge of the opening range. */
  orbDistance: number | null;
  spread: number | null;
  /** A setup fired on the last closed bar. */
  setupForming: boolean;
  formingLabel: string | null;
}

export interface DashboardPayload {
  now: number;
  sessionDate: string;
  minutesToClose: number;
  session: SessionState;
  blockReasons: string[];
  regime: RegimeSnapshot;
  headlines: Headline[];
  events: EventFlag[];
  tiles: WatchlistTile[];
  /** Live, actionable recommendations from setups that passed the backtest gate. */
  active: Recommendation[];
  /** Recommendations withheld because their setup has no passing backtest. */
  withheld: Array<{ recommendation: Recommendation; reason: string }>;
  history: Recommendation[];
  providerErrors: string[];
}

export async function buildDashboard(services: Services, now = Date.now()): Promise<DashboardPayload> {
  const sessionDate = sessionDateKey(now);
  const snapshot = await services.store.load(sessionDate);
  const providerErrors: string[] = [];

  const buffer = new BarBuffer(400);
  const symbols = [...new Set([...services.watchlist.map((i) => i.symbol), ...REGIME_SYMBOLS])];
  await Promise.all(
    symbols.map(async (symbol) => {
      try {
        buffer.appendMany(symbol, await services.marketData.getBars({ symbol, limit: 400 }));
      } catch (error) {
        providerErrors.push(`${symbol}: ${(error as Error).message}`);
      }
    }),
  );

  let quotes: Record<string, { spread: number }> = {};
  try {
    quotes = (await services.marketData.getQuotes?.(services.watchlist.map((i) => i.symbol))) ?? {};
  } catch (error) {
    providerErrors.push(`quotes: ${(error as Error).message}`);
  }

  const firstSymbol = services.watchlist[0]?.symbol ?? 'SPY';
  let context;
  try {
    context = await buildContext({
      symbol: firstSymbol,
      now,
      regimeBars: {
        spy: buffer.bars('SPY'),
        qqq: buffer.bars('QQQ'),
        xlk: buffer.bars('XLK'),
        vix: null,
      },
      news: services.news,
      calendar: services.calendar,
      guard: {
        blackoutMin: services.risk.eventBlackoutMin,
        earningsBlackoutDays: services.risk.earningsBlackoutDays,
      },
      maxHeadlines: 8,
    });
  } catch (error) {
    providerErrors.push(`context: ${(error as Error).message}`);
    const { emptyContext } = await import('@/lib/context/buildContext');
    context = emptyContext(now);
  }

  const gate = sessionGate(now, snapshot.counters, services.risk);

  const tiles: WatchlistTile[] = services.watchlist.map((instrument) => {
    const bars = buffer.bars(instrument.symbol);
    const features = computeFeatures(instrument.symbol, bars);
    const signals = features ? runSetups(features) : [];
    const sessionBars = features?.sessionBars ?? [];
    const first = sessionBars[0];
    const last = features?.last ?? null;

    return {
      symbol: instrument.symbol,
      name: instrument.name,
      type: instrument.type,
      last: last?.c ?? null,
      changePct: last && first && first.o > 0 ? ((last.c - first.o) / first.o) * 100 : null,
      relVol: features?.relVol ?? null,
      vwapDistance: features?.vwap != null && last ? last.c - features.vwap : null,
      orbDistance: orbDistance(features?.or15 ?? null, last),
      spread: quotes[instrument.symbol]?.spread ?? null,
      setupForming: signals.length > 0,
      formingLabel: signals[0]?.setup ?? null,
    };
  });

  const live = snapshot.recommendations.filter(
    (r) => r.userState !== 'DISMISSED' && r.validity !== 'EXPIRED' && r.validity !== 'INVALIDATED',
  );
  const active = live.filter((r) => isSetupApproved(r.setup));
  const withheld = live
    .filter((r) => !isSetupApproved(r.setup))
    .map((r) => ({ recommendation: r, reason: approvalSummary(r.setup) }));

  return {
    now,
    sessionDate,
    minutesToClose: minutesToClose(now),
    session: {
      counters: snapshot.counters,
      sessionStatus: gate.status,
      maxTrades: services.risk.maxTradesPerDay,
      dailyLossBudget: services.risk.dailyMaxLoss,
      equity: services.risk.equity,
      riskPct: services.risk.riskPct,
    },
    blockReasons: [...gate.reasons, ...context.blockReasons],
    regime: context.regime,
    headlines: context.headlines,
    events: context.events,
    tiles,
    active,
    withheld,
    history: [...snapshot.recommendations].sort((a, b) => b.createdAt - a.createdAt),
    providerErrors,
  };
}

function orbDistance(
  or: { high: number; low: number } | null,
  last: Bar | null,
): number | null {
  if (!or || !last) return null;
  const toHigh = last.c - or.high;
  const toLow = last.c - or.low;
  return Math.abs(toHigh) <= Math.abs(toLow) ? toHigh : toLow;
}
