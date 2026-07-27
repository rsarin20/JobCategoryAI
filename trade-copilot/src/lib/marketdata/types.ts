import type { Bar } from '@/lib/types';

/**
 * The seam between "where bars come from" and everything downstream.
 *
 * Signals, rules, risk and the LLM layer depend only on this interface, which is what makes the
 * cadence decision reversible: the 1-minute cron route and an always-on websocket worker are two
 * implementations of the same contract, and swapping Alpaca for Polygon/Finnhub/Databento touches
 * one file.
 */
export interface BarQuery {
  symbol: string;
  /** Inclusive start, epoch ms. */
  start?: number;
  /** Exclusive end, epoch ms. */
  end?: number;
  /** Most recent N bars when start/end are omitted. */
  limit?: number;
}

export interface Quote {
  symbol: string;
  bid: number;
  ask: number;
  /** ask - bid, in dollars. */
  spread: number;
  t: number;
}

export type BarHandler = (symbol: string, bar: Bar) => void;
export type Unsubscribe = () => void;

export interface MarketData {
  readonly name: string;
  /** Historical/backfill 1-minute bars, oldest first. */
  getBars(query: BarQuery): Promise<Bar[]>;
  /** Latest NBBO quote per symbol. Optional: replay sources have no quotes. */
  getQuotes?(symbols: string[]): Promise<Record<string, Quote>>;
  /**
   * Live 1-minute bars. Only the always-on worker uses this; the cron route polls `getBars`.
   * Returns a function that tears the subscription down.
   */
  subscribe?(symbols: string[], onBar: BarHandler): Promise<Unsubscribe>;
}

export class MarketDataError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'MarketDataError';
  }
}
