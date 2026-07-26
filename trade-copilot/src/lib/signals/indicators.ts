import type { Bar } from '@/lib/types';
import { minutesSinceOpen, sessionDateKey } from '@/lib/time';

/**
 * Deterministic, dependency-free indicators.
 *
 * Convention: every series function returns an array the same length as its input, with `null` for
 * indices inside the warm-up period. Callers must handle `null` rather than assuming warm data —
 * that is what keeps a fresh session from trading off half-formed averages.
 */

export function sma(values: number[], period: number): (number | null)[] {
  if (period <= 0) throw new Error('period must be > 0');
  const out: (number | null)[] = new Array(values.length).fill(null);
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i] as number;
    if (i >= period) sum -= values[i - period] as number;
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

/** Exponential moving average, seeded with the SMA of the first `period` values. */
export function ema(values: number[], period: number): (number | null)[] {
  if (period <= 0) throw new Error('period must be > 0');
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += values[i] as number;
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < values.length; i += 1) {
    prev = (values[i] as number) * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's RSI. */
export function rsi(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length <= period) return out;

  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i += 1) {
    const delta = (values[i] as number) - (values[i - 1] as number);
    if (delta >= 0) gain += delta;
    else loss -= delta;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  out[period] = rsiFrom(avgGain, avgLoss);

  for (let i = period + 1; i < values.length; i += 1) {
    const delta = (values[i] as number) - (values[i - 1] as number);
    const up = delta > 0 ? delta : 0;
    const down = delta < 0 ? -delta : 0;
    avgGain = (avgGain * (period - 1) + up) / period;
    avgLoss = (avgLoss * (period - 1) + down) / period;
    out[i] = rsiFrom(avgGain, avgLoss);
  }
  return out;
}

function rsiFrom(avgGain: number, avgLoss: number): number {
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return 100 - 100 / (1 + rs);
}

export function trueRange(bar: Bar, prev: Bar | undefined): number {
  if (!prev) return bar.h - bar.l;
  return Math.max(bar.h - bar.l, Math.abs(bar.h - prev.c), Math.abs(bar.l - prev.c));
}

/** Wilder's ATR. */
export function atr(bars: Bar[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  if (bars.length < period) return out;
  const tr: number[] = bars.map((b, i) => trueRange(b, bars[i - 1]));

  let seed = 0;
  for (let i = 0; i < period; i += 1) seed += tr[i] as number;
  let prev = seed / period;
  out[period - 1] = prev;
  for (let i = period; i < bars.length; i += 1) {
    prev = (prev * (period - 1) + (tr[i] as number)) / period;
    out[i] = prev;
  }
  return out;
}

export function typicalPrice(bar: Bar): number {
  return (bar.h + bar.l + bar.c) / 3;
}

/**
 * Session-anchored VWAP. Resets whenever the ET session date changes, so a multi-day buffer does
 * not smear yesterday's volume into today's anchor.
 */
export function vwap(bars: Bar[]): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  let cumPv = 0;
  let cumV = 0;
  let currentDate: string | null = null;

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i] as Bar;
    const date = sessionDateKey(bar.t);
    if (date !== currentDate) {
      currentDate = date;
      cumPv = 0;
      cumV = 0;
    }
    cumPv += typicalPrice(bar) * bar.v;
    cumV += bar.v;
    out[i] = cumV > 0 ? cumPv / cumV : bar.c;
  }
  return out;
}

/** Current bar volume divided by the mean of the previous `lookback` bars. */
export function relativeVolume(bars: Bar[], lookback = 20): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  for (let i = lookback; i < bars.length; i += 1) {
    let sum = 0;
    for (let j = i - lookback; j < i; j += 1) sum += (bars[j] as Bar).v;
    const mean = sum / lookback;
    out[i] = mean > 0 ? (bars[i] as Bar).v / mean : null;
  }
  return out;
}

/** Volume z-score against the previous `lookback` bars. Sharper than relvol for spike detection. */
export function volumeZScore(bars: Bar[], lookback = 20): (number | null)[] {
  const out: (number | null)[] = new Array(bars.length).fill(null);
  for (let i = lookback; i < bars.length; i += 1) {
    const window: number[] = [];
    for (let j = i - lookback; j < i; j += 1) window.push((bars[j] as Bar).v);
    const mean = window.reduce((a, b) => a + b, 0) / lookback;
    const variance = window.reduce((a, b) => a + (b - mean) ** 2, 0) / lookback;
    const sd = Math.sqrt(variance);
    out[i] = sd > 0 ? ((bars[i] as Bar).v - mean) / sd : null;
  }
  return out;
}

export interface OpeningRange {
  high: number;
  low: number;
  /** True once the full window has elapsed — a range is not tradeable while still forming. */
  complete: boolean;
  minutes: number;
  barCount: number;
}

/**
 * Opening range over the first `minutes` of the ET session for the session `bars` belong to.
 * Only bars from the same ET date as the last bar are considered.
 */
export function openingRange(bars: Bar[], minutes: 15 | 30 = 15): OpeningRange | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  const date = sessionDateKey(last.t);

  let high = -Infinity;
  let low = Infinity;
  let count = 0;
  for (const bar of bars) {
    if (sessionDateKey(bar.t) !== date) continue;
    const since = minutesSinceOpen(bar.t);
    if (since < 0 || since >= minutes) continue;
    high = Math.max(high, bar.h);
    low = Math.min(low, bar.l);
    count += 1;
  }
  if (count === 0) return null;
  return {
    high,
    low,
    complete: minutesSinceOpen(last.t) >= minutes,
    minutes,
    barCount: count,
  };
}

/** Highest high / lowest low of the current ET session up to and including the last bar. */
export function sessionExtremes(bars: Bar[]): { high: number; low: number } | null {
  const last = bars[bars.length - 1];
  if (!last) return null;
  const date = sessionDateKey(last.t);
  let high = -Infinity;
  let low = Infinity;
  let seen = false;
  for (const bar of bars) {
    if (sessionDateKey(bar.t) !== date) continue;
    high = Math.max(high, bar.h);
    low = Math.min(low, bar.l);
    seen = true;
  }
  return seen ? { high, low } : null;
}

/**
 * Swing low/high over the trailing `lookback` bars, used for structure-based stops.
 * Returns the extreme of the window, excluding nothing — callers pad it with a buffer.
 */
export function swingLow(bars: Bar[], lookback: number): number | null {
  const window = bars.slice(Math.max(0, bars.length - lookback));
  if (window.length === 0) return null;
  return Math.min(...window.map((b) => b.l));
}

export function swingHigh(bars: Bar[], lookback: number): number | null {
  const window = bars.slice(Math.max(0, bars.length - lookback));
  if (window.length === 0) return null;
  return Math.max(...window.map((b) => b.h));
}

/**
 * Value at the final index, or null. Deliberately does NOT scan backwards for the last non-null:
 * a null at the end means the indicator is not warm, and substituting a stale value there is how
 * you end up trading an average that does not exist yet.
 */
export function lastOf<T>(series: (T | null)[]): T | null {
  return series.length === 0 ? null : (series[series.length - 1] ?? null);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
