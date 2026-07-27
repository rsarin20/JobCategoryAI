import type { Bar } from '@/lib/types';
import { etTimeOnSameDay } from '@/lib/time';

/**
 * Deterministic synthetic multi-session tape.
 *
 * Exists so the backtest harness can be exercised end to end without provider keys — it validates
 * the PLUMBING, never the edge. A random walk has no exploitable structure, so any expectancy it
 * produces is sampling noise. `renderMarkdown` prints that caveat on every synthetic run.
 */

export interface SyntheticOptions {
  symbols: string[];
  sessions: number;
  seed?: number;
  /** ET date the first session lands on. Weekends are skipped. */
  startDate?: string;
  barsPerSession?: number;
  basePrice?: Record<string, number>;
}

/** mulberry32 — small, fast, and identical across runs. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function syntheticHistory(options: SyntheticOptions): Record<string, Bar[]> {
  const random = rng(options.seed ?? 42);
  const barsPerSession = options.barsPerSession ?? 390;
  const startDate = options.startDate ?? '2024-01-02';
  const out: Record<string, Bar[]> = {};

  const dayStarts: number[] = [];
  let cursor = Date.parse(`${startDate}T15:00:00Z`);
  while (dayStarts.length < options.sessions) {
    const weekday = new Date(cursor).getUTCDay();
    if (weekday !== 0 && weekday !== 6) dayStarts.push(etTimeOnSameDay(cursor, 9, 30));
    cursor += 24 * 3600_000;
  }

  for (const symbol of options.symbols) {
    const bars: Bar[] = [];
    let price = options.basePrice?.[symbol] ?? defaultPrice(symbol);

    for (const open of dayStarts) {
      // Each session gets its own drift and volatility so trending and choppy days both appear.
      const drift = (random() - 0.5) * 0.0004;
      const vol = 0.0004 + random() * 0.0009;
      price *= 1 + (random() - 0.5) * 0.004; // overnight gap

      for (let i = 0; i < barsPerSession; i += 1) {
        const shock = (random() - 0.5) * 2 * vol;
        const close = price * (1 + drift + shock);
        const spread = Math.abs(close - price) + price * vol * random();
        const high = Math.max(price, close) + spread * 0.5;
        const low = Math.min(price, close) - spread * 0.5;
        // Volume is U-shaped across the session, with random spikes — enough structure for the
        // relative-volume filters to behave like they would on a real tape.
        const shape = 1.6 - Math.sin((Math.PI * i) / barsPerSession);
        const volume = Math.round(50_000 * shape * (0.6 + random() * 1.4));

        bars.push({
          t: open + i * 60_000,
          o: round2(price),
          h: round2(high),
          l: round2(low),
          c: round2(close),
          v: volume,
        });
        price = close;
      }
    }
    out[symbol] = bars;
  }

  return out;
}

function defaultPrice(symbol: string): number {
  switch (symbol.toUpperCase()) {
    case 'SPY':
      return 500;
    case 'QQQ':
      return 430;
    case 'XLK':
      return 200;
    case 'MSFT':
      return 400;
    default:
      return 100;
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
