import { describe, expect, it } from 'vitest';
import { runTick } from './tick';
import { MemoryStore } from '@/lib/store';
import { ReplayMarketData } from '@/lib/marketdata/replay';
import { NullNewsFeed, StaticNewsFeed } from '@/lib/context/news';
import { StaticEventCalendar } from '@/lib/context/events';
import { AlwaysAcceptClient } from '@/lib/llm/client';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { requireInstrument } from '@/lib/config/instruments';
import { buildDay, chop, FIXTURE_DAY, priorSessionTail, ramp, sessionOpen } from '@/lib/testing/fixtures';
import { etTimeOnSameDay } from '@/lib/time';
import type { Bar, Instrument } from '@/lib/types';
import { AlwaysAcceptClient as Stub } from '@/lib/llm/client';

const OPEN = sessionOpen();
/** The ORB fixture triggers on the bar opening at minute 23, i.e. known at minute 24. */
const TRIGGER_TIME = OPEN + 24 * 60_000;

const FIXTURE_INSTRUMENT: Instrument = { ...requireInstrument('MSFT'), minAtr: 0.1 };

const orbDay = buildDay([...chop(100, 0.2, 15), ...ramp(100, 100.15, 8), 100.3, ...ramp(100.3, 101.5, 40)], {
  wick: 0.03,
  volume: [...new Array(23).fill(1000), 2600, ...new Array(40).fill(1200)],
}).bars;

/** A flat, low-volume tape: nothing should ever fire on it. */
const quietDay = buildDay(new Array(80).fill(100), { wick: 0.02, volume: 1000 }).bars;

const indexBars = buildDay(ramp(500, 505, 80), { wick: 0.05, volume: 5000 }, priorSessionTail(ramp(498, 500, 60)))
  .bars;

function deps(overrides: Partial<Parameters<typeof runTick>[0]> = {}) {
  const source = new ReplayMarketData({
    MSFT: orbDay,
    SPY: indexBars,
    QQQ: indexBars,
    XLK: indexBars,
  });
  source.setClock(TRIGGER_TIME);
  return {
    now: TRIGGER_TIME,
    marketData: source,
    news: new NullNewsFeed(),
    calendar: new StaticEventCalendar([]),
    llm: new AlwaysAcceptClient(),
    store: new MemoryStore(),
    risk: DEFAULT_RISK,
    watchlist: [FIXTURE_INSTRUMENT],
    ...overrides,
  };
}

describe('runTick', () => {
  it('produces a recommendation when a setup fires and every gate passes', async () => {
    const store = new MemoryStore();
    const result = await runTick(deps({ store }));

    expect(result.escalated).toBe(1);
    expect(result.created).toHaveLength(1);

    const snapshot = await store.load(result.sessionDate);
    const recommendation = snapshot.recommendations[0];
    expect(recommendation?.ticket.action).toBe('BUY');
    expect(recommendation?.ticket.time_in_force).toBe('DAY');
    expect(recommendation?.ticket.rr_ratio).toBeGreaterThanOrEqual(3);
    expect(recommendation?.ticket.size_shares).toBeGreaterThan(0);
    expect(recommendation?.chart.length).toBeGreaterThan(0);
    expect(snapshot.counters.tradesRecommended).toBe(1);
    expect(snapshot.counters.llmCalls).toBe(1);
  });

  it('writes an append-only log entry for the recommendation', async () => {
    const store = new MemoryStore();
    const result = await runTick(deps({ store }));
    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.log.some((entry) => entry.kind === 'recommendation')).toBe(true);
  });

  it('does nothing on a quiet tape', async () => {
    const source = new ReplayMarketData({ MSFT: quietDay, SPY: indexBars, QQQ: indexBars, XLK: indexBars });
    source.setClock(TRIGGER_TIME);
    const result = await runTick(deps({ marketData: source }));
    expect(result.created).toEqual([]);
    expect(result.escalated).toBe(0);
  });

  it('does not call the LLM when the event guard is closed', async () => {
    const calendar = new StaticEventCalendar([
      { kind: 'cpi', label: 'CPI 08:30 ET', t: TRIGGER_TIME + 10 * 60_000, scope: 'market' },
    ]);
    const store = new MemoryStore();
    const result = await runTick(deps({ calendar, store }));

    expect(result.created).toEqual([]);
    expect(result.rejections.join(' ')).toContain('CPI');
    expect((await store.load(result.sessionDate)).counters.llmCalls).toBe(0);
  });

  it('does not recommend outside market hours', async () => {
    const result = await runTick(deps({ now: etTimeOnSameDay(FIXTURE_DAY, 7, 0) }));
    expect(result.status).toBe('PRE_OPEN');
    expect(result.created).toEqual([]);
  });

  it('does not recommend once the daily loss budget is spent', async () => {
    const store = new MemoryStore();
    const seeded = await store.load('2024-03-05');
    await store.save({ ...seeded, counters: { ...seeded.counters, realizedLoss: 400 } });

    const result = await runTick(deps({ store }));
    expect(result.status).toBe('BLOCKED');
    expect(result.created).toEqual([]);
  });

  it('debounces: a second tick on the same bar does not re-recommend', async () => {
    const store = new MemoryStore();
    await runTick(deps({ store }));
    const second = await runTick(deps({ store, now: TRIGGER_TIME + 60_000 }));
    expect(second.created).toEqual([]);
    expect((await store.load(second.sessionDate)).recommendations).toHaveLength(1);
  });

  it('carries counters across ticks in the same session', async () => {
    const store = new MemoryStore();
    await runTick(deps({ store }));
    const result = await runTick(deps({ store, now: TRIGGER_TIME + 60_000 }));
    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.counters.tradesRecommended).toBe(1);
  });

  it('updates a live recommendation validity as price moves away', async () => {
    const store = new MemoryStore();
    await runTick(deps({ store }));

    const later = TRIGGER_TIME + 5 * 60_000;
    const source = new ReplayMarketData({ MSFT: orbDay, SPY: indexBars, QQQ: indexBars, XLK: indexBars });
    source.setClock(later);
    const result = await runTick(deps({ store, now: later, marketData: source }));

    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.recommendations[0]?.validity).not.toBe('ENTRY_IN_RANGE');
  });

  it('records a hypothetical loss against the daily budget when a ticket is stopped', async () => {
    // Trigger, then feed a tape that reverses hard through the stop.
    const store = new MemoryStore();
    await runTick(deps({ store }));

    const reversal: Bar[] = [
      ...orbDay.slice(0, orbDay.length - 40),
      ...ramp(100.3, 99.0, 20).map((c, i) => ({
        t: TRIGGER_TIME + i * 60_000,
        o: c,
        h: c + 0.05,
        l: c - 0.05,
        c,
        v: 1500,
      })),
    ];
    const later = TRIGGER_TIME + 20 * 60_000;
    const source = new ReplayMarketData({ MSFT: reversal, SPY: indexBars, QQQ: indexBars, XLK: indexBars });
    source.setClock(later);

    const result = await runTick(deps({ store, now: later, marketData: source }));
    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.recommendations[0]?.validity).toBe('INVALIDATED');
    expect(snapshot.recommendations[0]?.outcome).toBe('stop');
    expect(snapshot.counters.realizedLoss).toBeGreaterThan(0);
  });

  it('surfaces a data provider failure instead of trading blind', async () => {
    const broken = {
      name: 'broken',
      async getBars() {
        throw new Error('provider timeout');
      },
    };
    const result = await runTick(deps({ marketData: broken }));
    expect(result.errors.join(' ')).toContain('provider timeout');
    expect(result.created).toEqual([]);
  });

  it('keeps a stand-aside out of the recommendation list but still counts the LLM call', async () => {
    const alwaysAside = {
      model: 'stub:always-aside',
      async reason(input: Parameters<Stub['reason']>[0]) {
        return {
          ticket: {
            ticker: input.instrument.symbol,
            action: 'STAND_ASIDE' as const,
            entry: 0,
            stop: 0,
            target: 0,
            scale_out: [],
            rr_ratio: 0,
            size_shares: 0,
            confidence: 0,
            rationale: 'Tape is too thin to expect a 3R follow-through.',
            news_basis: 'none',
            regime: 'neutral' as const,
            invalidation: 'n/a',
            time_in_force: 'DAY' as const,
          },
          raw: '',
          attempts: 1,
          latencyMs: 5,
          model: 'stub:always-aside',
          fallbackReason: null,
        };
      },
    };
    const store = new MemoryStore();
    const result = await runTick(deps({ store, llm: alwaysAside }));

    expect(result.standAsides).toBe(1);
    expect(result.created).toEqual([]);
    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.recommendations).toHaveLength(0);
    expect(snapshot.counters.llmCalls).toBe(1);
    expect(snapshot.counters.tradesRecommended).toBe(0);
  });

  it('still builds context when a news feed is configured', async () => {
    const news = new StaticNewsFeed([
      {
        id: 'h1',
        symbols: ['MSFT'],
        t: TRIGGER_TIME - 3 * 60_000,
        source: 'Reuters',
        title: 'Microsoft raises Azure capacity outlook',
        url: 'https://example.com/1',
      },
    ]);
    const store = new MemoryStore();
    const result = await runTick(deps({ store, news }));
    const snapshot = await store.load(result.sessionDate);
    expect(snapshot.recommendations[0]?.headlineIds).toContain('h1');
  });
});
