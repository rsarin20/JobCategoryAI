import 'server-only';
import { getEnv, missingKeys, type AppEnv } from '@/lib/config/env';
import { loadRiskConfig } from '@/lib/config/risk';
import { WATCHLIST } from '@/lib/config/instruments';
import { AlpacaMarketData } from '@/lib/marketdata/alpaca';
import { ReplayMarketData } from '@/lib/marketdata/replay';
import { AlpacaNewsFeed, NullNewsFeed, type NewsFeed } from '@/lib/context/news';
import { parseCalendarJson, StaticEventCalendar, type EventCalendar } from '@/lib/context/events';
import { AnthropicReasoningClient, type ReasoningClient } from '@/lib/llm/client';
import { createStore, type Store } from '@/lib/store';
import type { MarketData } from '@/lib/marketdata/types';
import type { RiskConfig } from '@/lib/config/risk';
import type { Instrument } from '@/lib/types';

/**
 * Server-side wiring. The only place providers are constructed, so there is exactly one path from
 * environment variables to a live client — and it is unreachable from any client component.
 */

export interface Services {
  env: AppEnv;
  risk: RiskConfig;
  watchlist: Instrument[];
  marketData: MarketData;
  news: NewsFeed;
  calendar: EventCalendar;
  llm: ReasoningClient | null;
  store: Store;
  /** Non-empty when required credentials are missing; the tick refuses to run. */
  missing: string[];
}

export function getServices(): Services {
  const env = getEnv();
  const risk = loadRiskConfig();
  const missing = missingKeys(env);

  const marketData: MarketData =
    env.alpacaKey && env.alpacaSecret
      ? new AlpacaMarketData({
          keyId: env.alpacaKey,
          secretKey: env.alpacaSecret,
          dataUrl: env.alpacaDataUrl,
          feed: (process.env.ALPACA_FEED as 'iex' | 'sip' | undefined) ?? 'iex',
        })
      : // No credentials: an empty replay source, so routes answer honestly instead of crashing.
        new ReplayMarketData({});

  const news: NewsFeed =
    env.alpacaKey && env.alpacaSecret
      ? new AlpacaNewsFeed({ keyId: env.alpacaKey, secretKey: env.alpacaSecret, dataUrl: env.alpacaDataUrl })
      : new NullNewsFeed();

  const calendar = new StaticEventCalendar(parseCalendarJson(process.env.EVENT_CALENDAR_JSON));

  const llm = env.anthropicApiKey
    ? new AnthropicReasoningClient({ apiKey: env.anthropicApiKey, model: env.anthropicModel })
    : null;

  return {
    env,
    risk,
    watchlist: WATCHLIST,
    marketData,
    news,
    calendar,
    llm,
    store: createStore({ kvUrl: env.kvUrl, kvToken: env.kvToken }),
    missing,
  };
}

/**
 * Guards the tick route. A shared secret is required whenever one is configured, so a public URL
 * cannot be used to burn the day's LLM budget.
 */
export function authorizeCron(request: Request, env: AppEnv): { ok: boolean; reason?: string } {
  if (!env.cronSecret) {
    return { ok: false, reason: 'CRON_SECRET is not configured — refusing to run an unauthenticated tick' };
  }
  const header = request.headers.get('authorization') ?? '';
  const provided = header.startsWith('Bearer ') ? header.slice(7) : request.headers.get('x-cron-secret');
  if (provided !== env.cronSecret) return { ok: false, reason: 'bad or missing cron secret' };
  return { ok: true };
}
