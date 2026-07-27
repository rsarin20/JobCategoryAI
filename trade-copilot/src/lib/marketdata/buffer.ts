import type { Bar } from '@/lib/types';

export const DEFAULT_CAPACITY = 400;

/**
 * Rolling per-symbol 1-minute bar buffer.
 *
 * Invariants the rest of the engine relies on:
 *  - bars are sorted ascending by `t`
 *  - a bar timestamp appears at most once (a re-delivered bar overwrites, it does not duplicate)
 *  - length never exceeds `capacity`
 *
 * Capacity defaults to 400 bars: comfortably more than the >=200 the indicators need, and enough to
 * carry a prior-session tail for warm EMA(50)/ATR(14) at the opening bell.
 */
export class BarBuffer {
  private readonly bySymbol = new Map<string, Bar[]>();

  constructor(private readonly capacity: number = DEFAULT_CAPACITY) {}

  append(symbol: string, bar: Bar): void {
    this.appendMany(symbol, [bar]);
  }

  appendMany(symbol: string, bars: Bar[]): void {
    if (bars.length === 0) return;
    const key = symbol.toUpperCase();
    const existing = this.bySymbol.get(key) ?? [];
    const merged = new Map<number, Bar>();
    for (const bar of existing) merged.set(bar.t, bar);
    // Later writes win: a bar re-delivered with settled volume replaces the provisional one.
    for (const bar of bars) merged.set(bar.t, bar);

    const sorted = [...merged.values()].sort((a, b) => a.t - b.t);
    this.bySymbol.set(key, sorted.slice(Math.max(0, sorted.length - this.capacity)));
  }

  /** Bars oldest-first. Returns a copy; callers may not mutate the buffer through it. */
  bars(symbol: string): Bar[] {
    return [...(this.bySymbol.get(symbol.toUpperCase()) ?? [])];
  }

  last(symbol: string): Bar | null {
    const bars = this.bySymbol.get(symbol.toUpperCase());
    return bars && bars.length > 0 ? (bars[bars.length - 1] as Bar) : null;
  }

  size(symbol: string): number {
    return this.bySymbol.get(symbol.toUpperCase())?.length ?? 0;
  }

  symbols(): string[] {
    return [...this.bySymbol.keys()];
  }

  clear(symbol?: string): void {
    if (symbol) this.bySymbol.delete(symbol.toUpperCase());
    else this.bySymbol.clear();
  }
}
