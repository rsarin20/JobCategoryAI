import { describe, expect, it } from 'vitest';
import { BarBuffer } from './buffer';
import { ReplayMarketData } from './replay';
import { pathToBars, ramp, sessionOpen } from '@/lib/testing/fixtures';
import type { Bar } from '@/lib/types';

const OPEN = sessionOpen();

function bar(minute: number, close: number, volume = 1000): Bar {
  return { t: OPEN + minute * 60_000, o: close, h: close, l: close, c: close, v: volume };
}

describe('BarBuffer', () => {
  it('keeps bars sorted even when they arrive out of order', () => {
    const buffer = new BarBuffer();
    buffer.append('MSFT', bar(2, 102));
    buffer.append('MSFT', bar(0, 100));
    buffer.append('MSFT', bar(1, 101));
    expect(buffer.bars('MSFT').map((b) => b.c)).toEqual([100, 101, 102]);
  });

  it('overwrites rather than duplicates a re-delivered bar', () => {
    const buffer = new BarBuffer();
    buffer.append('MSFT', bar(0, 100, 500));
    buffer.append('MSFT', bar(0, 100.5, 1500));
    expect(buffer.size('MSFT')).toBe(1);
    expect(buffer.last('MSFT')?.v).toBe(1500);
  });

  it('evicts the oldest bars beyond capacity', () => {
    const buffer = new BarBuffer(10);
    for (let i = 0; i < 25; i += 1) buffer.append('MSFT', bar(i, 100 + i));
    expect(buffer.size('MSFT')).toBe(10);
    expect(buffer.bars('MSFT')[0]?.c).toBe(115);
  });

  it('is symbol-scoped and case-insensitive', () => {
    const buffer = new BarBuffer();
    buffer.append('msft', bar(0, 100));
    buffer.append('SPY', bar(0, 500));
    expect(buffer.size('MSFT')).toBe(1);
    expect(buffer.last('spy')?.c).toBe(500);
    expect(buffer.symbols().sort()).toEqual(['MSFT', 'SPY']);
  });

  it('hands out copies so callers cannot mutate the buffer', () => {
    const buffer = new BarBuffer();
    buffer.append('MSFT', bar(0, 100));
    buffer.bars('MSFT').push(bar(1, 999));
    expect(buffer.size('MSFT')).toBe(1);
  });

  it('holds at least the 200 bars the indicators need', () => {
    const buffer = new BarBuffer();
    for (let i = 0; i < 260; i += 1) buffer.append('MSFT', bar(i, 100));
    expect(buffer.size('MSFT')).toBeGreaterThanOrEqual(200);
  });
});

describe('ReplayMarketData', () => {
  const bars = pathToBars(OPEN, ramp(100, 110, 30));
  const source = new ReplayMarketData({ MSFT: bars });

  it('returns everything with the clock unset', async () => {
    expect((await source.getBars({ symbol: 'MSFT' })).length).toBe(30);
  });

  it('hides bars that have not closed yet', async () => {
    source.setClock(OPEN + 10 * 60_000);
    const visible = await source.getBars({ symbol: 'MSFT' });
    // Bars opening at minute 0..9 have closed by minute 10.
    expect(visible.length).toBe(10);
    expect(visible[visible.length - 1]?.t).toBe(OPEN + 9 * 60_000);
  });

  it('honours limit as "most recent N"', async () => {
    source.setClock(Number.POSITIVE_INFINITY);
    const visible = await source.getBars({ symbol: 'MSFT', limit: 5 });
    expect(visible.length).toBe(5);
    expect(visible[4]?.t).toBe(OPEN + 29 * 60_000);
  });

  it('returns an empty series for an unknown symbol', async () => {
    expect(await source.getBars({ symbol: 'NOPE' })).toEqual([]);
  });
});
