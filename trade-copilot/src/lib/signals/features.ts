import type { Bar } from '@/lib/types';
import { minutesSinceOpen, sessionDateKey } from '@/lib/time';
import {
  atr,
  ema,
  lastOf,
  openingRange,
  relativeVolume,
  rsi,
  sessionExtremes,
  swingHigh,
  swingLow,
  volumeZScore,
  vwap,
  type OpeningRange,
} from './indicators';

/**
 * Every indicator a setup may consult, computed once per tick from the same bar buffer.
 * Setups read this frame and nothing else — that keeps them pure and cheap to fixture-test.
 */
export interface Features {
  symbol: string;
  bars: Bar[];
  last: Bar;
  prev: Bar | null;
  vwap: number | null;
  ema9: number | null;
  ema20: number | null;
  ema50: number | null;
  ema9Prev: number | null;
  ema20Prev: number | null;
  rsi14: number | null;
  atr14: number | null;
  relVol: number | null;
  volZ: number | null;
  or15: OpeningRange | null;
  or30: OpeningRange | null;
  sessionHigh: number | null;
  sessionLow: number | null;
  /** High/low of the most recent completed prior session in the buffer — real overhead supply. */
  priorSessionHigh: number | null;
  priorSessionLow: number | null;
  minutesSinceOpen: number;
  /** Bars in the current ET session, oldest first. */
  sessionBars: Bar[];
}

export const MIN_BARS_FOR_SIGNALS = 50;

export function computeFeatures(symbol: string, bars: Bar[]): Features | null {
  const last = bars[bars.length - 1];
  if (!last) return null;

  const closes = bars.map((b) => b.c);
  const ema9Series = ema(closes, 9);
  const ema20Series = ema(closes, 20);
  const ema50Series = ema(closes, 50);
  const date = sessionDateKey(last.t);
  const sessionBars = bars.filter((b) => sessionDateKey(b.t) === date);
  const prior = priorSessionRange(bars, date);

  return {
    symbol,
    bars,
    last,
    prev: bars[bars.length - 2] ?? null,
    vwap: lastOf(vwap(bars)),
    ema9: lastOf(ema9Series),
    ema20: lastOf(ema20Series),
    ema50: lastOf(ema50Series),
    ema9Prev: ema9Series[ema9Series.length - 2] ?? null,
    ema20Prev: ema20Series[ema20Series.length - 2] ?? null,
    rsi14: lastOf(rsi(closes, 14)),
    atr14: lastOf(atr(bars, 14)),
    relVol: lastOf(relativeVolume(bars, 20)),
    volZ: lastOf(volumeZScore(bars, 20)),
    or15: openingRange(bars, 15),
    or30: openingRange(bars, 30),
    sessionHigh: sessionExtremes(bars)?.high ?? null,
    sessionLow: sessionExtremes(bars)?.low ?? null,
    priorSessionHigh: prior?.high ?? null,
    priorSessionLow: prior?.low ?? null,
    minutesSinceOpen: minutesSinceOpen(last.t),
    sessionBars,
  };
}

function priorSessionRange(bars: Bar[], currentDate: string): { high: number; low: number } | null {
  let priorDate: string | null = null;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const date = sessionDateKey((bars[i] as Bar).t);
    if (date !== currentDate) {
      priorDate = date;
      break;
    }
  }
  if (!priorDate) return null;
  const window = bars.filter((b) => sessionDateKey(b.t) === priorDate);
  if (window.length === 0) return null;
  return {
    high: Math.max(...window.map((b) => b.h)),
    low: Math.min(...window.map((b) => b.l)),
  };
}

export { swingHigh, swingLow };
