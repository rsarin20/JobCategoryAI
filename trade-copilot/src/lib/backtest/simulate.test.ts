import { describe, expect, it } from 'vitest';
import { simulateTrade } from './simulate';
import type { Bar } from '@/lib/types';
import { sessionOpen } from '@/lib/testing/fixtures';

const OPEN = sessionOpen();
const FLATTEN = OPEN + 380 * 60_000;
const SCALE_OUT = [{ at_R: 1.5, pct: 50 }];

function bar(minute: number, low: number, high: number, close = (low + high) / 2): Bar {
  return { t: OPEN + minute * 60_000, o: close, h: high, l: low, c: close, v: 1000 };
}

const base = {
  side: 'long' as const,
  entry: 100,
  stop: 99,
  target: 103,
  scaleOut: SCALE_OUT,
  flattenAt: FLATTEN,
};

describe('simulateTrade — long', () => {
  it('banks the partial then pays 3R when the target is reached', () => {
    const bars = [bar(1, 99.8, 100.5), bar(2, 100.4, 101.6), bar(3, 101.2, 103.2)];
    const result = simulateTrade({ ...base, bars });
    expect(result.outcome).toBe('target');
    expect(result.scaledOut).toBe(true);
    // 50% at 1.5R + 50% at 3R
    expect(result.rMultiple).toBeCloseTo(2.25, 3);
  });

  it('loses exactly 1R when stopped before the partial', () => {
    const bars = [bar(1, 99.9, 100.2), bar(2, 98.9, 100.0)];
    const result = simulateTrade({ ...base, bars });
    expect(result.outcome).toBe('stop');
    expect(result.rMultiple).toBe(-1);
    expect(result.scaledOut).toBe(false);
  });

  it('keeps the partial when the runner is stopped at breakeven', () => {
    const bars = [bar(1, 100, 101.6), bar(2, 99.5, 101.0)];
    const result = simulateTrade({ ...base, bars });
    expect(result.outcome).toBe('breakeven');
    expect(result.rMultiple).toBeCloseTo(0.75, 3);
  });

  it('assumes the stop was hit first when one bar spans both levels', () => {
    const bars = [bar(1, 98.5, 103.5)];
    expect(simulateTrade({ ...base, bars }).outcome).toBe('stop');
  });

  it('flattens into the close rather than carrying overnight', () => {
    const bars = [bar(378, 100, 100.4, 100.3), bar(379, 100.1, 100.6, 100.5)];
    const result = simulateTrade({ ...base, bars, flattenAt: OPEN + 380 * 60_000 });
    expect(result.outcome).toBe('flat_at_close');
    expect(result.rMultiple).toBeCloseTo(0.5, 3);
  });

  it('subtracts costs from the result', () => {
    const bars = [bar(1, 99.8, 100.5), bar(2, 100.4, 101.6), bar(3, 101.2, 103.2)];
    const clean = simulateTrade({ ...base, bars });
    const costly = simulateTrade({ ...base, bars, costPerShare: 0.02 });
    expect(costly.rMultiple).toBeLessThan(clean.rMultiple);
    expect(clean.rMultiple - costly.rMultiple).toBeCloseTo(0.02, 3);
  });

  it('tracks adverse and favourable excursion in R', () => {
    const bars = [bar(1, 99.5, 101.0), bar(2, 100.4, 101.6), bar(3, 101.2, 103.2)];
    const result = simulateTrade({ ...base, bars });
    expect(result.maeR).toBeCloseTo(0.5, 2);
    expect(result.mfeR).toBeGreaterThanOrEqual(3);
  });

  it('reports never_entered when a touch entry is never filled', () => {
    const bars = [bar(1, 100.5, 101.0), bar(2, 100.6, 101.2)];
    const result = simulateTrade({ ...base, bars, entryModel: 'touch' });
    expect(result.outcome).toBe('never_entered');
    expect(result.rMultiple).toBe(0);
  });

  it('fills a touch entry once price trades back to it', () => {
    const bars = [bar(1, 100.5, 101.0), bar(2, 99.95, 101.2), bar(3, 101.4, 103.5)];
    const result = simulateTrade({ ...base, bars, entryModel: 'touch' });
    expect(result.outcome).toBe('target');
  });

  it('returns nothing for a zero-width stop', () => {
    const bars = [bar(1, 99, 104)];
    expect(simulateTrade({ ...base, stop: 100, bars }).outcome).toBe('never_entered');
  });

  it('returns nothing when there are no bars after the trigger', () => {
    expect(simulateTrade({ ...base, bars: [] }).outcome).toBe('never_entered');
  });
});

describe('simulateTrade — short', () => {
  const short = {
    side: 'short' as const,
    entry: 100,
    stop: 101,
    target: 97,
    scaleOut: SCALE_OUT,
    flattenAt: FLATTEN,
  };

  it('pays out on a move down to target', () => {
    const bars = [bar(1, 99.5, 100.2), bar(2, 98.4, 99.6), bar(3, 96.8, 98.5)];
    const result = simulateTrade({ ...short, bars });
    expect(result.outcome).toBe('target');
    expect(result.rMultiple).toBeCloseTo(2.25, 3);
  });

  it('loses 1R when the stop above entry is taken out', () => {
    const bars = [bar(1, 99.8, 101.2)];
    const result = simulateTrade({ ...short, bars });
    expect(result.outcome).toBe('stop');
    expect(result.rMultiple).toBe(-1);
  });

  it('measures excursion in the short direction', () => {
    const bars = [bar(1, 99.0, 100.5), bar(2, 98.4, 99.6), bar(3, 96.8, 98.5)];
    const result = simulateTrade({ ...short, bars });
    expect(result.maeR).toBeCloseTo(0.5, 2);
  });
});

describe('simulateTrade — no scale-out plan', () => {
  it('is all-or-nothing at the full R target', () => {
    const bars = [bar(1, 99.8, 100.5), bar(2, 100.4, 103.5)];
    const result = simulateTrade({ ...base, scaleOut: [], bars });
    expect(result.rMultiple).toBeCloseTo(3, 3);
    expect(result.scaledOut).toBe(false);
  });
});
