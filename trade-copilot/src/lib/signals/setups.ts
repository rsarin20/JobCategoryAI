import type { Bar, SetupId, SignalEvent, Side } from '@/lib/types';
import { round2, swingHigh, swingLow } from './indicators';
import { MIN_BARS_FOR_SIGNALS, type Features } from './features';

/**
 * Three momentum-biased setups. That is the whole library, on purpose.
 *
 * 1:3 favours trades that trend away from entry; mean-reversion rarely travels 3R, so nothing here
 * fades a move. Breadth without validation is how a signal engine overfits itself into losses —
 * a fourth setup ships only after it clears the backtest harness.
 *
 * Every function is pure: (Features) -> SignalEvent | null. No clocks, no I/O, no randomness.
 */

/**
 * Stop bounds, in ATR(14) units of the 1-minute bar.
 *
 * Above the cap, the structural invalidation is so far away that a 3R target implies a move the
 * session will not deliver — the setup is rejected rather than having its stop tightened. Tightening
 * a stop to manufacture a 3R is the single most expensive mistake this engine could make: it turns
 * a valid thesis into noise-stopped losses.
 */
const MAX_STOP_ATR = 2.5;
/** Below the floor, the stop is inside the bar-to-bar noise and will be hit at random. */
const MIN_STOP_ATR = 0.25;

export interface SetupOptions {
  /** Bars into the session after which a fresh breakout is a chase, not a signal. */
  maxMinutesSinceOpen?: number;
}

function stopIsSane(entry: number, stop: number, atr14: number): boolean {
  const risk = Math.abs(entry - stop);
  return risk >= MIN_STOP_ATR * atr14 && risk <= MAX_STOP_ATR * atr14 && risk > 0;
}

function bodyPosition(bar: Bar): number {
  const range = bar.h - bar.l;
  if (range <= 0) return 0.5;
  return (bar.c - bar.l) / range;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function ready(f: Features): boolean {
  return (
    f.bars.length >= MIN_BARS_FOR_SIGNALS &&
    f.atr14 !== null &&
    f.vwap !== null &&
    f.ema9 !== null &&
    f.ema20 !== null &&
    f.rsi14 !== null &&
    f.relVol !== null &&
    f.atr14 > 0
  );
}

function makeSignal(
  setup: SetupId,
  f: Features,
  side: Side,
  stop: number,
  obstacle: number | null,
  strength: number,
  evidence: Record<string, number | string | boolean>,
): SignalEvent {
  return {
    setup,
    symbol: f.symbol,
    // Bars carry their OPEN time; a signal is only knowable at the bar's close.
    t: f.last.t + 60_000,
    side,
    price: round2(f.last.c),
    proposedStop: round2(stop),
    nextObstacle: obstacle === null ? null : round2(obstacle),
    strength: clamp01(strength),
    evidence,
  };
}

/**
 * Setup 1 — Opening Range Breakout.
 * The session's first 15 minutes define the day's initial balance. A high-volume close outside it,
 * on the right side of VWAP with EMAs aligned, is the cleanest momentum trigger of the day.
 */
export function openingRangeBreakout(f: Features, opts: SetupOptions = {}): SignalEvent | null {
  const maxMinutes = opts.maxMinutesSinceOpen ?? 120;
  if (!ready(f)) return null;
  const or = f.or15;
  if (!or || !or.complete) return null;
  if (f.minutesSinceOpen < 15 || f.minutesSinceOpen > maxMinutes) return null;

  const atr14 = f.atr14 as number;
  const vwapNow = f.vwap as number;
  const ema9 = f.ema9 as number;
  const ema20 = f.ema20 as number;
  const relVol = f.relVol as number;
  const buffer = 0.1 * atr14;
  const close = f.last.c;

  // Chasing a breakout that has already run is the classic way to buy the top of the move.
  const extensionCap = 1.0 * atr14;

  if (
    close > or.high + buffer &&
    close - or.high <= extensionCap &&
    close > vwapNow &&
    ema9 > ema20 &&
    relVol >= 1.5 &&
    bodyPosition(f.last) >= 0.6
  ) {
    const stop = Math.min(f.last.l, or.high) - buffer;
    if (!stopIsSane(close, stop, atr14)) return null;
    const obstacle = f.priorSessionHigh !== null && f.priorSessionHigh > close ? f.priorSessionHigh : null;
    const strength = 0.5 + 0.15 * Math.min(2, relVol - 1.5) + 0.2 * bodyPosition(f.last);
    return makeSignal('opening_range_breakout', f, 'long', stop, obstacle, strength, {
      or15_high: round2(or.high),
      or15_low: round2(or.low),
      close: round2(close),
      vwap: round2(vwapNow),
      rel_volume: Number(relVol.toFixed(2)),
      extension_atr: Number(((close - or.high) / atr14).toFixed(2)),
      minutes_since_open: f.minutesSinceOpen,
    });
  }

  if (
    close < or.low - buffer &&
    or.low - close <= extensionCap &&
    close < vwapNow &&
    ema9 < ema20 &&
    relVol >= 1.5 &&
    bodyPosition(f.last) <= 0.4
  ) {
    const stop = Math.max(f.last.h, or.low) + buffer;
    if (!stopIsSane(close, stop, atr14)) return null;
    const obstacle = f.priorSessionLow !== null && f.priorSessionLow < close ? f.priorSessionLow : null;
    const strength = 0.5 + 0.15 * Math.min(2, relVol - 1.5) + 0.2 * (1 - bodyPosition(f.last));
    return makeSignal('opening_range_breakout', f, 'short', stop, obstacle, strength, {
      or15_high: round2(or.high),
      or15_low: round2(or.low),
      close: round2(close),
      vwap: round2(vwapNow),
      rel_volume: Number(relVol.toFixed(2)),
      extension_atr: Number(((or.low - close) / atr14).toFixed(2)),
      minutes_since_open: f.minutesSinceOpen,
    });
  }

  return null;
}

const RECLAIM_LOOKBACK = 10;
const RECLAIM_MIN_BARS_BELOW = 5;

/**
 * Setup 2 — VWAP reclaim.
 * Price spends the morning under VWAP (sellers in control), then closes back above it on
 * expanding volume. The reclaim flips the session's reference price; institutions benchmarking to
 * VWAP become buyers. Mirrored for the short side (a VWAP loss).
 */
export function vwapReclaim(f: Features, _opts: SetupOptions = {}): SignalEvent | null {
  if (!ready(f)) return null;
  if (f.minutesSinceOpen < 20) return null; // needs a session VWAP with real volume behind it

  const atr14 = f.atr14 as number;
  const vwapNow = f.vwap as number;
  const rsi14 = f.rsi14 as number;
  const relVol = f.relVol as number;
  const ema9 = f.ema9 as number;
  const ema9Prev = f.ema9Prev;
  const buffer = 0.08 * atr14;
  const close = f.last.c;

  const window = f.sessionBars.slice(-RECLAIM_LOOKBACK - 1, -1);
  if (window.length < RECLAIM_LOOKBACK) return null;

  // The VWAP series for prior bars is approximated by the current anchor: what we actually need is
  // "price was trading on the other side", and the session anchor moves slowly enough for that.
  const barsBelow = window.filter((b) => b.c < vwapNow).length;
  const barsAbove = window.filter((b) => b.c > vwapNow).length;

  if (
    close > vwapNow + buffer &&
    barsBelow >= RECLAIM_MIN_BARS_BELOW &&
    relVol >= 1.2 &&
    rsi14 >= 45 &&
    ema9Prev !== null &&
    ema9 >= ema9Prev &&
    bodyPosition(f.last) >= 0.55
  ) {
    const structure = swingLow(f.sessionBars.slice(-5), 5);
    if (structure === null) return null;
    const stop = structure - buffer;
    if (!stopIsSane(close, stop, atr14)) return null;
    const obstacle = f.sessionHigh !== null && f.sessionHigh > close + buffer ? f.sessionHigh : null;
    const strength = 0.45 + 0.1 * Math.min(2, relVol - 1.2) + 0.02 * (rsi14 - 45);
    return makeSignal('vwap_reclaim', f, 'long', stop, obstacle, strength, {
      vwap: round2(vwapNow),
      close: round2(close),
      bars_below_vwap: barsBelow,
      rsi14: Number(rsi14.toFixed(1)),
      rel_volume: Number(relVol.toFixed(2)),
    });
  }

  if (
    close < vwapNow - buffer &&
    barsAbove >= RECLAIM_MIN_BARS_BELOW &&
    relVol >= 1.2 &&
    rsi14 <= 55 &&
    ema9Prev !== null &&
    ema9 <= ema9Prev &&
    bodyPosition(f.last) <= 0.45
  ) {
    const structure = swingHigh(f.sessionBars.slice(-5), 5);
    if (structure === null) return null;
    const stop = structure + buffer;
    if (!stopIsSane(close, stop, atr14)) return null;
    const obstacle = f.sessionLow !== null && f.sessionLow < close - buffer ? f.sessionLow : null;
    const strength = 0.45 + 0.1 * Math.min(2, relVol - 1.2) + 0.02 * (55 - rsi14);
    return makeSignal('vwap_reclaim', f, 'short', stop, obstacle, strength, {
      vwap: round2(vwapNow),
      close: round2(close),
      bars_above_vwap: barsAbove,
      rsi14: Number(rsi14.toFixed(1)),
      rel_volume: Number(relVol.toFixed(2)),
    });
  }

  return null;
}

const PULLBACK_LOOKBACK = 4;

/**
 * Setup 3 — EMA pullback continuation.
 * In an established trend (9 > 20 > 50, price on the trend side of VWAP), price pulls back into the
 * 9/20 band and then closes back out of it. Entry is a continuation, so the runner has the whole
 * trend leg to reach target.
 */
export function emaPullbackContinuation(f: Features, _opts: SetupOptions = {}): SignalEvent | null {
  if (!ready(f) || f.ema50 === null) return null;
  if (f.minutesSinceOpen < 30) return null;

  const atr14 = f.atr14 as number;
  const vwapNow = f.vwap as number;
  const ema9 = f.ema9 as number;
  const ema20 = f.ema20 as number;
  const ema50 = f.ema50 as number;
  const rsi14 = f.rsi14 as number;
  const relVol = f.relVol as number;
  const buffer = 0.1 * atr14;
  const close = f.last.c;
  const recent = f.bars.slice(-PULLBACK_LOOKBACK - 1, -1);
  if (recent.length < PULLBACK_LOOKBACK) return null;

  const uptrend = ema9 > ema20 && ema20 > ema50 && close > vwapNow;
  const downtrend = ema9 < ema20 && ema20 < ema50 && close < vwapNow;

  if (uptrend) {
    const touched = recent.some((b) => b.l <= ema9 + buffer);
    if (
      touched &&
      close > ema9 &&
      close > f.last.o &&
      rsi14 >= 45 &&
      rsi14 <= 75 &&
      relVol >= 1.0 &&
      bodyPosition(f.last) >= 0.55
    ) {
      const structure = swingLow(f.bars.slice(-PULLBACK_LOOKBACK - 1), PULLBACK_LOOKBACK + 1);
      if (structure === null) return null;
      const stop = structure - buffer;
      if (!stopIsSane(close, stop, atr14)) return null;
      const obstacle = f.sessionHigh !== null && f.sessionHigh > close + buffer ? f.sessionHigh : null;
      const strength = 0.45 + 0.1 * Math.min(2, relVol - 1) + 0.15 * clamp01((ema9 - ema20) / atr14);
      return makeSignal('ema_pullback_continuation', f, 'long', stop, obstacle, strength, {
        ema9: round2(ema9),
        ema20: round2(ema20),
        ema50: round2(ema50),
        vwap: round2(vwapNow),
        rsi14: Number(rsi14.toFixed(1)),
        rel_volume: Number(relVol.toFixed(2)),
      });
    }
  }

  if (downtrend) {
    const touched = recent.some((b) => b.h >= ema9 - buffer);
    if (
      touched &&
      close < ema9 &&
      close < f.last.o &&
      rsi14 <= 55 &&
      rsi14 >= 25 &&
      relVol >= 1.0 &&
      bodyPosition(f.last) <= 0.45
    ) {
      const structure = swingHigh(f.bars.slice(-PULLBACK_LOOKBACK - 1), PULLBACK_LOOKBACK + 1);
      if (structure === null) return null;
      const stop = structure + buffer;
      if (!stopIsSane(close, stop, atr14)) return null;
      const obstacle = f.sessionLow !== null && f.sessionLow < close - buffer ? f.sessionLow : null;
      const strength = 0.45 + 0.1 * Math.min(2, relVol - 1) + 0.15 * clamp01((ema20 - ema9) / atr14);
      return makeSignal('ema_pullback_continuation', f, 'short', stop, obstacle, strength, {
        ema9: round2(ema9),
        ema20: round2(ema20),
        ema50: round2(ema50),
        vwap: round2(vwapNow),
        rsi14: Number(rsi14.toFixed(1)),
        rel_volume: Number(relVol.toFixed(2)),
      });
    }
  }

  return null;
}

export const SETUPS: Array<{
  id: SetupId;
  label: string;
  run: (f: Features, opts?: SetupOptions) => SignalEvent | null;
}> = [
  { id: 'opening_range_breakout', label: 'Opening range breakout', run: openingRangeBreakout },
  { id: 'vwap_reclaim', label: 'VWAP reclaim', run: vwapReclaim },
  { id: 'ema_pullback_continuation', label: 'EMA pullback continuation', run: emaPullbackContinuation },
];

/** Runs every setup over one feature frame. Order is stable; strength is for ranking only. */
export function runSetups(f: Features, opts: SetupOptions = {}): SignalEvent[] {
  return SETUPS.map((s) => s.run(f, opts)).filter((s): s is SignalEvent => s !== null);
}
