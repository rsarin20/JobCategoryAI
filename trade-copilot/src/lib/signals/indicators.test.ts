import { describe, expect, it } from 'vitest';
import {
  atr,
  ema,
  lastOf,
  openingRange,
  relativeVolume,
  rsi,
  sessionExtremes,
  sma,
  swingHigh,
  swingLow,
  trueRange,
  typicalPrice,
  volumeZScore,
  vwap,
} from './indicators';
import type { Bar } from '@/lib/types';
import { etTimeOnSameDay } from '@/lib/time';

/** 2024-03-05 was a regular Tuesday session. */
const DAY = Date.parse('2024-03-05T15:00:00Z');
const OPEN = etTimeOnSameDay(DAY, 9, 30);

function bar(minuteOffset: number, o: number, h: number, l: number, c: number, v = 1000): Bar {
  return { t: OPEN + minuteOffset * 60_000, o, h, l, c, v };
}

function flatBars(closes: number[], startMinute = 0): Bar[] {
  return closes.map((c, i) => bar(startMinute + i, c, c + 0.1, c - 0.1, c));
}

describe('sma', () => {
  it('is null through the warm-up window', () => {
    expect(sma([1, 2, 3], 3).slice(0, 2)).toEqual([null, null]);
  });

  it('averages the trailing window', () => {
    expect(sma([1, 2, 3, 4, 5], 3)).toEqual([null, null, 2, 3, 4]);
  });

  it('rejects a non-positive period', () => {
    expect(() => sma([1, 2], 0)).toThrow();
  });
});

describe('ema', () => {
  it('seeds with the SMA of the first period values', () => {
    const out = ema([1, 2, 3, 4, 5], 3);
    expect(out[2]).toBeCloseTo(2, 10);
  });

  it('applies the 2/(n+1) smoothing constant', () => {
    // seed = 2, k = 0.5 => 4*0.5 + 2*0.5 = 3, then 5*0.5 + 3*0.5 = 4
    const out = ema([1, 2, 3, 4, 5], 3);
    expect(out[3]).toBeCloseTo(3, 10);
    expect(out[4]).toBeCloseTo(4, 10);
  });

  it('is entirely null when there is not enough data', () => {
    expect(ema([1, 2], 5).every((v) => v === null)).toBe(true);
  });

  it('converges to a constant series', () => {
    const out = ema(new Array(60).fill(100), 20);
    expect(lastOf(out)).toBeCloseTo(100, 10);
  });
});

describe('rsi', () => {
  it('returns 100 for an unbroken advance', () => {
    const values = Array.from({ length: 30 }, (_, i) => 100 + i);
    expect(lastOf(rsi(values, 14))).toBeCloseTo(100, 6);
  });

  it('returns 0 for an unbroken decline', () => {
    const values = Array.from({ length: 30 }, (_, i) => 100 - i);
    expect(lastOf(rsi(values, 14))).toBeCloseTo(0, 6);
  });

  it('sits near 50 when gains and losses alternate evenly', () => {
    const values: number[] = [];
    for (let i = 0; i < 60; i += 1) values.push(100 + (i % 2));
    const value = lastOf(rsi(values, 14));
    expect(value).not.toBeNull();
    expect(value as number).toBeGreaterThan(40);
    expect(value as number).toBeLessThan(60);
  });

  it('matches a hand-computed Wilder value', () => {
    // Classic worked example: 14 deltas of +1 then a single -2.
    const values = [100];
    for (let i = 0; i < 14; i += 1) values.push((values[values.length - 1] as number) + 1);
    values.push((values[values.length - 1] as number) - 2);
    // avgGain = (1*13/14) = 0.928..., avgLoss = 2/14 = 0.142857
    const expected = 100 - 100 / (1 + (14 / 14) * (13 / 14) / (2 / 14));
    expect(lastOf(rsi(values, 14))).toBeCloseTo(expected, 6);
  });

  it('is null until period + 1 samples exist', () => {
    const out = rsi([1, 2, 3], 14);
    expect(out.every((v) => v === null)).toBe(true);
  });
});

describe('trueRange / atr', () => {
  it('uses the bar range when there is no previous bar', () => {
    expect(trueRange(bar(0, 10, 12, 9, 11), undefined)).toBe(3);
  });

  it('accounts for gaps against the previous close', () => {
    const prev = bar(0, 10, 10.5, 9.5, 10);
    const gapUp = bar(1, 14, 14.5, 13.5, 14);
    expect(trueRange(gapUp, prev)).toBeCloseTo(4.5, 10);
  });

  it('equals the constant range for a constant-range series', () => {
    const bars = Array.from({ length: 40 }, (_, i) => bar(i, 100, 101, 100, 100.5));
    expect(lastOf(atr(bars, 14))).toBeCloseTo(1, 6);
  });

  it('is null before the period completes', () => {
    const bars = Array.from({ length: 10 }, (_, i) => bar(i, 100, 101, 99, 100));
    expect(atr(bars, 14).every((v) => v === null)).toBe(true);
  });
});

describe('vwap', () => {
  it('equals the typical price on the first bar', () => {
    const b = bar(0, 100, 102, 98, 101, 500);
    expect(vwap([b])[0]).toBeCloseTo(typicalPrice(b), 10);
  });

  it('weights by volume, not by bar count', () => {
    const bars = [bar(0, 100, 100, 100, 100, 100), bar(1, 200, 200, 200, 200, 900)];
    // (100*100 + 200*900) / 1000 = 190
    expect(lastOf(vwap(bars))).toBeCloseTo(190, 10);
  });

  it('resets at the session boundary', () => {
    const dayOne = flatBars([100, 100, 100]);
    const nextOpen = etTimeOnSameDay(DAY + 24 * 3600_000, 9, 30);
    const dayTwo: Bar[] = [{ t: nextOpen, o: 200, h: 200, l: 200, c: 200, v: 1000 }];
    expect(lastOf(vwap([...dayOne, ...dayTwo]))).toBeCloseTo(200, 10);
  });
});

describe('relativeVolume / volumeZScore', () => {
  it('reports 1.0 for a bar matching its trailing average', () => {
    const bars = Array.from({ length: 25 }, (_, i) => bar(i, 100, 100, 100, 100, 1000));
    expect(lastOf(relativeVolume(bars, 20))).toBeCloseTo(1, 10);
  });

  it('reports 3.0 for a triple-volume bar', () => {
    const bars = Array.from({ length: 24 }, (_, i) => bar(i, 100, 100, 100, 100, 1000));
    bars.push(bar(24, 100, 100, 100, 100, 3000));
    expect(lastOf(relativeVolume(bars, 20))).toBeCloseTo(3, 10);
  });

  it('gives a null z-score when the trailing window has no variance', () => {
    const bars = Array.from({ length: 25 }, (_, i) => bar(i, 100, 100, 100, 100, 1000));
    expect(lastOf(volumeZScore(bars, 20))).toBeNull();
  });

  it('gives a large positive z-score for a volume spike', () => {
    const bars = Array.from({ length: 24 }, (_, i) =>
      bar(i, 100, 100, 100, 100, 1000 + (i % 3) * 10),
    );
    bars.push(bar(24, 100, 100, 100, 100, 5000));
    const z = lastOf(volumeZScore(bars, 20));
    expect(z as number).toBeGreaterThan(10);
  });
});

describe('openingRange', () => {
  it('is incomplete while the window is still forming', () => {
    const bars = Array.from({ length: 5 }, (_, i) => bar(i, 100, 101, 99, 100));
    const or = openingRange(bars, 15);
    expect(or?.complete).toBe(false);
    expect(or?.barCount).toBe(5);
  });

  it('captures the high and low of the first 15 minutes only', () => {
    const bars: Bar[] = [];
    for (let i = 0; i < 15; i += 1) bars.push(bar(i, 100, 101, 99, 100));
    bars.push(bar(15, 100, 120, 80, 100)); // outside the window
    const or = openingRange(bars, 15);
    expect(or?.high).toBe(101);
    expect(or?.low).toBe(99);
    expect(or?.complete).toBe(true);
  });

  it('ignores bars from a previous session', () => {
    const prevOpen = etTimeOnSameDay(DAY - 24 * 3600_000, 9, 30);
    const stale: Bar = { t: prevOpen, o: 50, h: 500, l: 5, c: 50, v: 1 };
    const bars = [stale, ...Array.from({ length: 16 }, (_, i) => bar(i, 100, 101, 99, 100))];
    const or = openingRange(bars, 15);
    expect(or?.high).toBe(101);
    expect(or?.low).toBe(99);
  });

  it('returns null with no bars', () => {
    expect(openingRange([], 15)).toBeNull();
  });
});

describe('sessionExtremes / swings', () => {
  it('tracks the session high and low', () => {
    const bars = [bar(0, 100, 105, 95, 100), bar(1, 100, 110, 99, 100)];
    expect(sessionExtremes(bars)).toEqual({ high: 110, low: 95 });
  });

  it('reads swings from the trailing lookback only', () => {
    const bars = [bar(0, 100, 200, 1, 100), bar(1, 100, 101, 99, 100), bar(2, 100, 102, 98, 100)];
    expect(swingHigh(bars, 2)).toBe(102);
    expect(swingLow(bars, 2)).toBe(98);
  });
});

describe('lastOf', () => {
  it('does not substitute a stale value for a null tail', () => {
    expect(lastOf([1, 2, null])).toBeNull();
  });

  it('returns null for an empty series', () => {
    expect(lastOf([])).toBeNull();
  });
});
