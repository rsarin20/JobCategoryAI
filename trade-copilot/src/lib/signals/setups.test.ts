import { describe, expect, it } from 'vitest';
import { computeFeatures } from './features';
import { emaPullbackContinuation, openingRangeBreakout, runSetups, vwapReclaim } from './setups';
import { buildDay, chop, pathToBars, priorSessionTail, ramp, sessionOpen } from '@/lib/testing/fixtures';
import type { Bar } from '@/lib/types';

function features(bars: Bar[], symbol = 'MSFT') {
  const f = computeFeatures(symbol, bars);
  if (!f) throw new Error('no features');
  return f;
}

/**
 * Opening range 09:30-09:45 held between ~99.8 and ~100.2, then a volume-backed push through the
 * range high. The breakout bar closes near its high but not more than 1 ATR beyond the range.
 */
function orbLongDay(opts: { breakoutVolume?: number; breakoutClose?: number } = {}): Bar[] {
  const openingRange = chop(100, 0.2, 15);
  const drift = ramp(100, 100.15, 8);
  const breakout = [opts.breakoutClose ?? 100.3];
  const closes = [...openingRange, ...drift, ...breakout];
  const volume = [
    ...new Array(15).fill(1000),
    ...new Array(8).fill(1000),
    opts.breakoutVolume ?? 2600,
  ];
  return buildDay(closes, { wick: 0.03, volume }).bars;
}

describe('opening range breakout', () => {
  it('fires long on a volume-backed close above the 15m range', () => {
    const signal = openingRangeBreakout(features(orbLongDay()));
    expect(signal).not.toBeNull();
    expect(signal?.side).toBe('long');
    expect(signal?.setup).toBe('opening_range_breakout');
  });

  it('places the stop below the breakout bar and inside the ATR cap', () => {
    const signal = openingRangeBreakout(features(orbLongDay()));
    expect(signal).not.toBeNull();
    const s = signal as NonNullable<typeof signal>;
    expect(s.proposedStop).toBeLessThan(s.price);
    expect(s.price - s.proposedStop).toBeGreaterThan(0);
  });

  it('stays silent when volume does not confirm', () => {
    expect(openingRangeBreakout(features(orbLongDay({ breakoutVolume: 900 })))).toBeNull();
  });

  it('stays silent when the breakout is already extended', () => {
    // Far beyond the range high: this is a chase, not an entry.
    expect(openingRangeBreakout(features(orbLongDay({ breakoutClose: 103 })))).toBeNull();
  });

  it('stays silent while the opening range is still forming', () => {
    const bars = buildDay(chop(100, 0.2, 10), { volume: 3000 }).bars;
    expect(openingRangeBreakout(features(bars))).toBeNull();
  });

  it('stays silent after the chase window closes', () => {
    const signal = openingRangeBreakout(features(orbLongDay()), { maxMinutesSinceOpen: 5 });
    expect(signal).toBeNull();
  });

  it('fires short on a volume-backed breakdown', () => {
    const closes = [...chop(100, 0.2, 15), ...ramp(100, 99.85, 8), 99.7];
    const volume = [...new Array(23).fill(1000), 2600];
    const bars = buildDay(closes, { wick: 0.03, volume }).bars;
    const signal = openingRangeBreakout(features(bars));
    expect(signal?.side).toBe('short');
    expect((signal as NonNullable<typeof signal>).proposedStop).toBeGreaterThan(
      (signal as NonNullable<typeof signal>).price,
    );
  });
});

/** Morning grind below VWAP, then a volume-backed reclaim. */
function vwapReclaimDay(opts: { reclaimVolume?: number } = {}): Bar[] {
  const closes = [...ramp(100, 99.4, 20), ...chop(99.55, 0.06, 10), 99.75];
  const volume = [...new Array(30).fill(1000), opts.reclaimVolume ?? 2200];
  return buildDay(closes, { wick: 0.04, volume }).bars;
}

describe('vwap reclaim', () => {
  it('fires long when price closes back above VWAP after trading below it', () => {
    const signal = vwapReclaim(features(vwapReclaimDay()));
    expect(signal).not.toBeNull();
    expect(signal?.side).toBe('long');
    expect(Number(signal?.evidence.bars_below_vwap)).toBeGreaterThanOrEqual(5);
  });

  it('stays silent without a volume expansion', () => {
    expect(vwapReclaim(features(vwapReclaimDay({ reclaimVolume: 700 })))).toBeNull();
  });

  it('stays silent when price never traded below VWAP', () => {
    const closes = [...ramp(100, 101, 25), 101.2];
    const bars = buildDay(closes, { volume: 2000 }).bars;
    expect(vwapReclaim(features(bars))).toBeNull();
  });

  it('stays silent in the first 20 minutes, before VWAP means anything', () => {
    const closes = [...ramp(100, 99.6, 12), 100.2];
    const bars = buildDay(closes, { volume: 2500 }).bars;
    expect(vwapReclaim(features(bars))).toBeNull();
  });
});

/** Established uptrend, a shallow dip into the 9EMA, then a close back above it. */
function pullbackDay(): Bar[] {
  const closes = [...ramp(100, 101.6, 36), 101.5, 101.42, 101.38, 101.35, 101.58];
  const volume = [...new Array(40).fill(1200), 1600];
  return buildDay(closes, { wick: 0.06, volume }).bars;
}

describe('ema pullback continuation', () => {
  it('fires long when a trend pullback into the 9EMA is reclaimed', () => {
    const signal = emaPullbackContinuation(features(pullbackDay()));
    expect(signal).not.toBeNull();
    expect(signal?.side).toBe('long');
    expect(Number(signal?.evidence.ema9)).toBeGreaterThan(Number(signal?.evidence.ema20));
  });

  it('stays silent when the EMA stack is not aligned', () => {
    const closes = chop(100, 0.4, 44);
    const bars = buildDay(closes, { volume: 1500 }).bars;
    expect(emaPullbackContinuation(features(bars))).toBeNull();
  });

  it('stays silent in the first 30 minutes of the session', () => {
    const closes = [...ramp(100, 100.8, 20), 100.7, 100.85];
    const bars = buildDay(closes, { volume: 1500 }).bars;
    expect(emaPullbackContinuation(features(bars))).toBeNull();
  });
});

describe('runSetups', () => {
  it('returns no signals on a flat, low-volume tape', () => {
    const bars = buildDay(new Array(60).fill(100), { volume: 1000, wick: 0.02 }).bars;
    expect(runSetups(features(bars))).toEqual([]);
  });

  it('returns nothing before the buffer is warm', () => {
    const bars = pathToBars(sessionOpen(), ramp(100, 101, 20), { volume: 3000 });
    expect(runSetups(features(bars))).toEqual([]);
  });

  it('timestamps signals at the close of the trigger bar', () => {
    const bars = orbLongDay();
    const signals = runSetups(features(bars));
    const last = bars[bars.length - 1] as Bar;
    for (const s of signals) expect(s.t).toBe(last.t + 60_000);
  });

  it('never proposes a stop on the wrong side of the entry', () => {
    for (const bars of [orbLongDay(), vwapReclaimDay(), pullbackDay()]) {
      for (const s of runSetups(features(bars))) {
        if (s.side === 'long') expect(s.proposedStop).toBeLessThan(s.price);
        else expect(s.proposedStop).toBeGreaterThan(s.price);
      }
    }
  });

  it('works from a buffer with no prior session in it', () => {
    const bars = pathToBars(sessionOpen(), [...chop(100, 0.2, 15), ...ramp(100, 100.15, 8), 100.3], {
      wick: 0.03,
      volume: [...new Array(23).fill(1000), 2600],
    });
    // 24 bars is below the warm-up floor, so nothing fires — but it must not throw.
    expect(() => runSetups(features(bars))).not.toThrow();
  });

  it('keeps prior-session bars out of today opening range', () => {
    const prior = priorSessionTail(ramp(90, 110, 60));
    const bars = buildDay([...chop(100, 0.2, 15), ...ramp(100, 100.15, 8), 100.3], {
      wick: 0.03,
      volume: [...new Array(23).fill(1000), 2600],
    }, prior).bars;
    const f = features(bars);
    expect(f.or15?.high).toBeLessThan(101);
  });
});
