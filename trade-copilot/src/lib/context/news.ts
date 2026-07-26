import type { Headline } from '@/lib/types';

/**
 * News abstraction. Alpaca's news endpoint is the default implementation; Polygon/Finnhub slot in
 * behind the same interface.
 */
export interface NewsQuery {
  /** Ticker-specific headlines. Omit for the market-wide feed. */
  symbols?: string[];
  /** Only headlines at or after this epoch ms. */
  since: number;
  limit?: number;
}

export interface NewsFeed {
  readonly name: string;
  getHeadlines(query: NewsQuery): Promise<Headline[]>;
}

/**
 * Words that make a headline macro. For an index_etf these are the ONLY headlines that matter —
 * SPY does not care that one component missed on gross margin.
 */
const MACRO_PATTERNS = [
  /\bfomc\b/i,
  /\bfed(eral reserve)?\b/i,
  /\brate (cut|hike|decision)\b/i,
  /\bcpi\b/i,
  /\binflation\b/i,
  /\bppi\b/i,
  /\bpayrolls?\b/i,
  /\bnfp\b/i,
  /\bunemployment\b/i,
  /\bjobless claims\b/i,
  /\bgdp\b/i,
  /\btariffs?\b/i,
  /\bgeopolitic/i,
  /\bwar\b/i,
  /\btreasury yields?\b/i,
  /\brecession\b/i,
  /\bpowell\b/i,
];

export function isMacroHeadline(headline: Pick<Headline, 'title' | 'summary'>): boolean {
  const text = `${headline.title} ${headline.summary ?? ''}`;
  return MACRO_PATTERNS.some((pattern) => pattern.test(text));
}

export interface AlpacaNewsConfig {
  keyId: string;
  secretKey: string;
  /** https://data.alpaca.markets */
  dataUrl: string;
  fetchImpl?: typeof fetch;
}

export class AlpacaNewsFeed implements NewsFeed {
  readonly name = 'alpaca-news';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: AlpacaNewsConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  async getHeadlines(query: NewsQuery): Promise<Headline[]> {
    const params = new URLSearchParams({
      start: new Date(query.since).toISOString(),
      limit: String(query.limit ?? 20),
      sort: 'desc',
      include_content: 'false',
    });
    if (query.symbols?.length) params.set('symbols', query.symbols.join(','));

    const url = `${this.config.dataUrl}/v1beta1/news?${params.toString()}`;
    const res = await this.fetchImpl(url, {
      headers: {
        'APCA-API-KEY-ID': this.config.keyId,
        'APCA-API-SECRET-KEY': this.config.secretKey,
        accept: 'application/json',
      },
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`Alpaca news failed: ${res.status}`);

    const body = (await res.json()) as {
      news?: Array<{
        id: number;
        headline: string;
        summary?: string;
        source: string;
        url: string;
        created_at: string;
        symbols?: string[];
      }>;
    };

    return (body.news ?? []).map((item) => ({
      id: String(item.id),
      symbols: item.symbols ?? [],
      t: Date.parse(item.created_at),
      source: item.source,
      title: item.headline,
      url: item.url,
      summary: item.summary,
    }));
  }
}

/** Fixed headlines — used by tests and by the backtest when replaying historical snapshots. */
export class StaticNewsFeed implements NewsFeed {
  readonly name = 'static-news';

  constructor(private readonly headlines: Headline[]) {}

  async getHeadlines(query: NewsQuery): Promise<Headline[]> {
    const wanted = query.symbols?.map((s) => s.toUpperCase());
    return this.headlines
      .filter((h) => h.t >= query.since)
      .filter((h) => !wanted || h.symbols.some((s) => wanted.includes(s.toUpperCase())))
      .sort((a, b) => b.t - a.t)
      .slice(0, query.limit ?? 20);
  }
}

/** No feed configured. Returns nothing rather than pretending the tape is quiet. */
export class NullNewsFeed implements NewsFeed {
  readonly name = 'none';
  async getHeadlines(): Promise<Headline[]> {
    return [];
  }
}
