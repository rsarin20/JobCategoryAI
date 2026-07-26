import type { Headline, MarketContext } from '@/lib/types';
import { newsPolicy } from '@/lib/config/instruments';
import { computeRegime, type RegimeInput } from './regime';
import { isMacroHeadline, type NewsFeed } from './news';
import { blockingReasons, evaluateEvents, type EventCalendar, type GuardConfig } from './events';

/**
 * Assembles the compact `context` object the LLM reads. Keep it small and structured — this is
 * prompt payload, and a wall of headlines is how a reasoning layer gets talked out of its rules.
 */

export interface BuildContextInput {
  symbol: string;
  now: number;
  regimeBars: RegimeInput;
  news: NewsFeed;
  calendar: EventCalendar;
  guard: GuardConfig;
  /** How far back to pull headlines. */
  newsLookbackMin?: number;
  maxHeadlines?: number;
}

export async function buildContext(input: BuildContextInput): Promise<MarketContext> {
  const { symbol, now, guard } = input;
  const policy = newsPolicy(symbol);
  const since = now - (input.newsLookbackMin ?? 180) * 60_000;
  const maxHeadlines = input.maxHeadlines ?? 6;

  const [tickerNews, marketNews, events] = await Promise.all([
    policy.useTickerHeadlines
      ? input.news.getHeadlines({ symbols: [symbol], since, limit: maxHeadlines })
      : Promise.resolve<Headline[]>([]),
    policy.useMacroHeadlines
      ? input.news.getHeadlines({ since, limit: maxHeadlines * 3 })
      : Promise.resolve<Headline[]>([]),
    input.calendar.getEvents([symbol], now),
  ]);

  // The market feed is noisy in both directions: for an index ETF only macro moves it, and for a
  // single stock a macro headline is the part of the market feed worth prompt space.
  const macro = marketNews.filter(isMacroHeadline);

  const headlines = dedupe([...tickerNews, ...macro])
    .sort((a, b) => b.t - a.t)
    .slice(0, maxHeadlines);

  const flags = evaluateEvents(events, symbol, now, guard);
  const reasons = blockingReasons(flags);

  return {
    asOf: now,
    regime: computeRegime(input.regimeBars),
    headlines,
    events: flags,
    entriesBlocked: reasons.length > 0,
    blockReasons: reasons,
  };
}

function dedupe(headlines: Headline[]): Headline[] {
  const seen = new Map<string, Headline>();
  for (const h of headlines) if (!seen.has(h.id)) seen.set(h.id, h);
  return [...seen.values()];
}

/** Trims the context to what the prompt actually needs — no URLs, no summaries, no nulls. */
export function contextForPrompt(context: MarketContext): Record<string, unknown> {
  return {
    regime: context.regime.regime,
    regime_reasons: context.regime.reasons,
    vix: context.regime.vix,
    index_trends: [context.regime.spy, context.regime.qqq, context.regime.xlk]
      .filter((s) => s !== null)
      .map((s) => ({
        symbol: s.symbol,
        vs_vwap: s.vwap !== null ? Number((s.last - s.vwap).toFixed(2)) : null,
        change_pct: Number(s.changePct.toFixed(2)),
        direction: s.direction,
      })),
    headlines: context.headlines.map((h) => ({
      id: h.id,
      minutes_ago: Math.round((context.asOf - h.t) / 60_000),
      source: h.source,
      title: h.title,
      symbols: h.symbols,
    })),
    events: context.events.map((e) => ({
      label: e.label,
      kind: e.kind,
      minutes_until: e.minutesUntil,
      blocking: e.blocking,
    })),
    entries_blocked: context.entriesBlocked,
    block_reasons: context.blockReasons,
  };
}

/** Context sources that are wired up but produced nothing, for the health route. */
export function emptyContext(now: number): MarketContext {
  return {
    asOf: now,
    regime: computeRegime({}),
    headlines: [],
    events: [],
    entriesBlocked: false,
    blockReasons: [],
  };
}
