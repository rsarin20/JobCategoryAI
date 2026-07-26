import type { Bar } from '@/lib/types';
import { etTimeOnSameDay } from '@/lib/time';

/**
 * Synthetic bar builders shared by the setup tests, the rule-engine tests and the demo backtest.
 * Deterministic by construction — no randomness, no clock reads — so a failing test always
 * describes the same market.
 */

export interface PathOptions {
  /** Wick size above/below the body, in dollars. */
  wick?: number;
  /** Per-bar volume; a single number applies to every bar. */
  volume?: number | number[];
  /** Open of the first bar (defaults to the first close). */
  firstOpen?: number;
}

/** Turns a close-price path into 1-minute bars starting at `startMs`, each bar opening at the previous close. */
export function pathToBars(startMs: number, closes: number[], opts: PathOptions = {}): Bar[] {
  const wick = opts.wick ?? 0.03;
  const volumes = opts.volume ?? 1000;
  return closes.map((c, i) => {
    const o = i === 0 ? (opts.firstOpen ?? c) : (closes[i - 1] as number);
    const v = Array.isArray(volumes) ? (volumes[i] ?? 1000) : volumes;
    return {
      t: startMs + i * 60_000,
      o: round(o),
      h: round(Math.max(o, c) + wick),
      l: round(Math.min(o, c) - wick),
      c: round(c),
      v,
    };
  });
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** A choppy path oscillating around `base` with amplitude `amp`. */
export function chop(base: number, amp: number, count: number, phase = 0): number[] {
  return Array.from({ length: count }, (_, i) => round(base + amp * Math.sin((i + phase) * 1.1)));
}

/** A linear ramp from `from` to `to` over `count` bars. */
export function ramp(from: number, to: number, count: number): number[] {
  if (count === 1) return [to];
  return Array.from({ length: count }, (_, i) => round(from + ((to - from) * i) / (count - 1)));
}

export const FIXTURE_DAY = Date.parse('2024-03-05T15:00:00Z'); // a Tuesday
export const PRIOR_DAY = FIXTURE_DAY - 24 * 3600_000; // the Monday

export function sessionOpen(dayMs: number = FIXTURE_DAY): number {
  return etTimeOnSameDay(dayMs, 9, 30);
}

/**
 * A warm-up tail from the previous session: 60 bars into the close, so EMA(50)/ATR(14) are warm on
 * the very first bar of the fixture day and `priorSessionHigh/Low` exist.
 */
export function priorSessionTail(closes?: number[], opts: PathOptions = {}): Bar[] {
  const path = closes ?? chop(100, 0.2, 60);
  const start = etTimeOnSameDay(PRIOR_DAY, 15, 0);
  return pathToBars(start, path, { wick: 0.05, volume: 1000, ...opts });
}

export interface DayFixture {
  bars: Bar[];
  /** Index in `bars` of the first bar of the fixture day. */
  todayStart: number;
}

/** Prior-session warm-up + today's path, as one continuous buffer. */
export function buildDay(todayCloses: number[], opts: PathOptions = {}, prior?: Bar[]): DayFixture {
  const warmup = prior ?? priorSessionTail();
  const today = pathToBars(sessionOpen(), todayCloses, opts);
  return { bars: [...warmup, ...today], todayStart: warmup.length };
}
