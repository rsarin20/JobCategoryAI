import type { Bar } from '@/lib/types';
import {
  MarketDataError,
  type BarHandler,
  type BarQuery,
  type MarketData,
  type Quote,
  type Unsubscribe,
} from './types';

/**
 * Alpaca implementation of `MarketData` (free real-time US equities).
 *
 * REST covers backfill and the 1-minute cron cadence. `subscribe` holds the websocket for the
 * always-on-worker upgrade path; nothing on Vercel calls it, because a serverless function cannot
 * own a long-lived socket.
 */

export interface AlpacaConfig {
  keyId: string;
  secretKey: string;
  /** https://data.alpaca.markets */
  dataUrl: string;
  /** 'iex' is the free tier; 'sip' requires a paid subscription. */
  feed?: 'iex' | 'sip';
  fetchImpl?: typeof fetch;
}

interface AlpacaBar {
  t: string;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export class AlpacaMarketData implements MarketData {
  readonly name = 'alpaca';
  private readonly feed: 'iex' | 'sip';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: AlpacaConfig) {
    this.feed = config.feed ?? 'iex';
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private headers(): Record<string, string> {
    return {
      'APCA-API-KEY-ID': this.config.keyId,
      'APCA-API-SECRET-KEY': this.config.secretKey,
      accept: 'application/json',
    };
  }

  async getBars(query: BarQuery): Promise<Bar[]> {
    const symbol = query.symbol.toUpperCase();
    const params = new URLSearchParams({
      timeframe: '1Min',
      feed: this.feed,
      adjustment: 'raw',
      limit: String(Math.min(10_000, query.limit ?? 1000)),
    });
    if (query.start) params.set('start', new Date(query.start).toISOString());
    if (query.end) params.set('end', new Date(query.end).toISOString());

    const out: Bar[] = [];
    let pageToken: string | undefined;

    do {
      if (pageToken) params.set('page_token', pageToken);
      const url = `${this.config.dataUrl}/v2/stocks/${encodeURIComponent(symbol)}/bars?${params.toString()}`;
      const res = await this.fetchImpl(url, { headers: this.headers(), cache: 'no-store' });
      if (!res.ok) {
        throw new MarketDataError(`Alpaca bars ${symbol} failed: ${res.status} ${await res.text()}`, res.status);
      }
      const body = (await res.json()) as { bars?: AlpacaBar[] | null; next_page_token?: string | null };
      for (const bar of body.bars ?? []) out.push(toBar(bar));
      pageToken = body.next_page_token ?? undefined;
    } while (pageToken && out.length < (query.limit ?? 1000));

    out.sort((a, b) => a.t - b.t);
    // `limit` means "the most recent N", so trim from the front once paging is done.
    return query.limit && out.length > query.limit ? out.slice(out.length - query.limit) : out;
  }

  async getQuotes(symbols: string[]): Promise<Record<string, Quote>> {
    if (symbols.length === 0) return {};
    const params = new URLSearchParams({ symbols: symbols.join(','), feed: this.feed });
    const url = `${this.config.dataUrl}/v2/stocks/quotes/latest?${params.toString()}`;
    const res = await this.fetchImpl(url, { headers: this.headers(), cache: 'no-store' });
    if (!res.ok) {
      throw new MarketDataError(`Alpaca quotes failed: ${res.status}`, res.status);
    }
    const body = (await res.json()) as {
      quotes?: Record<string, { bp: number; ap: number; t: string }>;
    };
    const out: Record<string, Quote> = {};
    for (const [symbol, q] of Object.entries(body.quotes ?? {})) {
      out[symbol] = {
        symbol,
        bid: q.bp,
        ask: q.ap,
        spread: Math.max(0, q.ap - q.bp),
        t: Date.parse(q.t),
      };
    }
    return out;
  }

  /**
   * Websocket 1-minute bars. Node 22 and modern browsers both expose a global WebSocket, so this
   * needs no transport dependency. Reconnects with backoff; the caller's buffer de-duplicates any
   * bars replayed across a reconnect.
   */
  async subscribe(symbols: string[], onBar: BarHandler): Promise<Unsubscribe> {
    const wsUrl = this.config.dataUrl.replace('https://data.', 'wss://stream.data.') + `/v2/${this.feed}`;
    let socket: WebSocket | null = null;
    let closed = false;
    let attempt = 0;

    const connect = (): void => {
      if (closed) return;
      socket = new WebSocket(wsUrl);

      socket.onopen = () => {
        attempt = 0;
        socket?.send(
          JSON.stringify({ action: 'auth', key: this.config.keyId, secret: this.config.secretKey }),
        );
      };

      socket.onmessage = (event: MessageEvent) => {
        const messages = JSON.parse(String(event.data)) as Array<Record<string, unknown>>;
        for (const msg of messages) {
          if (msg.T === 'success' && msg.msg === 'authenticated') {
            socket?.send(JSON.stringify({ action: 'subscribe', bars: symbols }));
          } else if (msg.T === 'b') {
            const symbol = String(msg.S);
            onBar(symbol, toBar(msg as unknown as AlpacaBar));
          } else if (msg.T === 'error') {
            // Auth/subscription errors are fatal for this socket; the reconnect path handles retry.
            socket?.close();
          }
        }
      };

      socket.onclose = () => {
        if (closed) return;
        attempt += 1;
        const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
        setTimeout(connect, delay);
      };
    };

    connect();

    return () => {
      closed = true;
      socket?.close();
    };
  }
}

function toBar(bar: AlpacaBar): Bar {
  return {
    t: Date.parse(bar.t),
    o: bar.o,
    h: bar.h,
    l: bar.l,
    c: bar.c,
    v: bar.v,
  };
}
