import type { Instrument, InstrumentType } from '@/lib/types';

/**
 * Watchlist v1 — deliberately tiny. Every added symbol needs its own backtest before it renders in
 * the UI.
 *
 * Vehicle note: SPY, not VOO. Same index, but SPY carries far more intraday liquidity (tighter
 * spread, deeper book), which is what matters for a day-only system. VOO is a buy-and-hold vehicle.
 */
export const WATCHLIST: Instrument[] = [
  {
    symbol: 'MSFT',
    name: 'Microsoft',
    type: 'single_stock',
    // Single stocks carry idiosyncratic range; 3R is reachable on a trending session.
    targetR: 3,
    minAtr: 0.35,
    tickSize: 0.01,
  },
  {
    symbol: 'SPY',
    name: 'S&P 500 ETF',
    type: 'index_etf',
    // Index intraday range is compressed: the backtest harness is the arbiter of whether this
    // stays at 2 or moves to 3. Do not raise it on intuition.
    targetR: 2,
    minAtr: 0.25,
    tickSize: 0.01,
  },
];

/** Context-only symbols. Never traded, only read for regime. */
export const REGIME_SYMBOLS = ['SPY', 'QQQ', 'XLK'] as const;

export function getInstrument(symbol: string): Instrument | undefined {
  return WATCHLIST.find((i) => i.symbol === symbol.toUpperCase());
}

export function requireInstrument(symbol: string): Instrument {
  const found = getInstrument(symbol);
  if (!found) throw new Error(`${symbol} is not on the watchlist`);
  return found;
}

export function instrumentType(symbol: string): InstrumentType {
  return getInstrument(symbol)?.type ?? 'single_stock';
}

/**
 * Instrument awareness, in one place:
 * - single_stock: company headlines matter, earnings guard is strict.
 * - index_etf: only macro news/regime moves it, so the news module collapses into the regime
 *   module and the macro-event guard becomes the central guard.
 */
export function newsPolicy(symbol: string): {
  useTickerHeadlines: boolean;
  useMacroHeadlines: boolean;
  earningsGuard: boolean;
} {
  const type = instrumentType(symbol);
  if (type === 'index_etf') {
    return { useTickerHeadlines: false, useMacroHeadlines: true, earningsGuard: false };
  }
  return { useTickerHeadlines: true, useMacroHeadlines: true, earningsGuard: true };
}
