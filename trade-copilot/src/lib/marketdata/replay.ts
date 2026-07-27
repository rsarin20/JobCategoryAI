import type { Bar } from '@/lib/types';
import type { BarQuery, MarketData, Quote } from './types';

/**
 * In-memory `MarketData` over a fixed set of bars.
 *
 * Used by the backtest harness and by tests, so replayed history flows through exactly the same
 * signal -> rule -> risk path as live data. `now` clamps what the source will reveal, which is what
 * stops the backtest from reading bars that had not printed yet.
 */
export class ReplayMarketData implements MarketData {
  readonly name = 'replay';
  private now = Number.POSITIVE_INFINITY;

  constructor(private readonly bySymbol: Record<string, Bar[]>) {}

  /** Hide every bar whose close is after `t`. Bars carry OPEN time, so the cutoff is t - 60s. */
  setClock(t: number): void {
    this.now = t;
  }

  async getBars(query: BarQuery): Promise<Bar[]> {
    const all = this.bySymbol[query.symbol.toUpperCase()] ?? [];
    const visible = all.filter((bar) => {
      const closeTime = bar.t + 60_000;
      if (closeTime > this.now) return false;
      if (query.start !== undefined && bar.t < query.start) return false;
      if (query.end !== undefined && bar.t >= query.end) return false;
      return true;
    });
    return query.limit && visible.length > query.limit
      ? visible.slice(visible.length - query.limit)
      : visible;
  }

  async getQuotes(symbols: string[]): Promise<Record<string, Quote>> {
    const out: Record<string, Quote> = {};
    for (const symbol of symbols) {
      const bars = await this.getBars({ symbol, limit: 1 });
      const last = bars[0];
      if (!last) continue;
      // Replay has no book; a nominal one-cent spread keeps downstream code honest about the type
      // without pretending to know the real NBBO.
      out[symbol.toUpperCase()] = {
        symbol: symbol.toUpperCase(),
        bid: last.c - 0.005,
        ask: last.c + 0.005,
        spread: 0.01,
        t: last.t + 60_000,
      };
    }
    return out;
  }
}
