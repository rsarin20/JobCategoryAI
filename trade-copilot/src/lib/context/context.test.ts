import { describe, expect, it } from 'vitest';
import { computeRegime, regimeAllows, trendSnapshot, VIX_CALM, VIX_PANIC } from './regime';
import { isMacroHeadline, StaticNewsFeed } from './news';
import {
  blockingReasons,
  evaluateEvents,
  parseCalendarJson,
  StaticEventCalendar,
  type CalendarEvent,
  type GuardConfig,
} from './events';
import { buildContext, contextForPrompt } from './buildContext';
import { pathToBars, ramp, chop, sessionOpen } from '@/lib/testing/fixtures';
import type { Headline } from '@/lib/types';

const OPEN = sessionOpen();
const NOW = OPEN + 60 * 60_000;

const up = pathToBars(OPEN, ramp(100, 101.5, 60), { volume: 1000 });
const down = pathToBars(OPEN, ramp(100, 98.5, 60), { volume: 1000 });
const flat = pathToBars(OPEN, chop(100, 0.1, 60), { volume: 1000 });

const GUARD: GuardConfig = { blackoutMin: 30, earningsBlackoutDays: 1 };

describe('trendSnapshot', () => {
  it('is null without enough bars', () => {
    expect(trendSnapshot('SPY', pathToBars(OPEN, ramp(100, 101, 5)))).toBeNull();
  });

  it('reads +1 for price above VWAP with EMAs stacked up', () => {
    expect(trendSnapshot('SPY', up)?.direction).toBe(1);
  });

  it('reads -1 for price below VWAP with EMAs stacked down', () => {
    expect(trendSnapshot('SPY', down)?.direction).toBe(-1);
  });
});

describe('computeRegime', () => {
  it('is risk_on when the indices trend together', () => {
    expect(computeRegime({ spy: up, qqq: up, xlk: up }).regime).toBe('risk_on');
  });

  it('is risk_off when the indices break down together', () => {
    expect(computeRegime({ spy: down, qqq: down, xlk: down }).regime).toBe('risk_off');
  });

  it('is neutral when the indices disagree', () => {
    expect(computeRegime({ spy: up, qqq: down, xlk: flat }).regime).toBe('neutral');
  });

  it('is neutral with no data at all, and says so', () => {
    const snapshot = computeRegime({});
    expect(snapshot.regime).toBe('neutral');
    expect(snapshot.reasons.join(' ')).toContain('no index data');
  });

  it('forces risk_off on a panic VIX even with indices up', () => {
    const snapshot = computeRegime({ spy: up, qqq: up, xlk: up, vix: VIX_PANIC + 2 });
    expect(snapshot.regime).toBe('risk_off');
    expect(snapshot.reasons.some((r) => r.includes('forced risk_off'))).toBe(true);
  });

  it('leaves risk_on intact on a calm VIX', () => {
    expect(computeRegime({ spy: up, qqq: up, xlk: up, vix: VIX_CALM - 1 }).regime).toBe('risk_on');
  });
});

describe('regimeAllows', () => {
  it('refuses counter-trend longs in risk_off', () => {
    expect(regimeAllows('risk_off', 'long')).toBe(false);
    expect(regimeAllows('risk_off', 'short')).toBe(true);
  });

  it('refuses counter-trend shorts in risk_on', () => {
    expect(regimeAllows('risk_on', 'short')).toBe(false);
  });

  it('allows both directions in neutral', () => {
    expect(regimeAllows('neutral', 'long')).toBe(true);
    expect(regimeAllows('neutral', 'short')).toBe(true);
  });
});

describe('isMacroHeadline', () => {
  it('recognises macro releases', () => {
    expect(isMacroHeadline({ title: 'CPI comes in hotter than expected' })).toBe(true);
    expect(isMacroHeadline({ title: 'Powell signals patience on rate cuts' })).toBe(true);
  });

  it('rejects single-name company news', () => {
    expect(isMacroHeadline({ title: 'Microsoft ships a new Surface laptop' })).toBe(false);
  });
});

describe('event guard', () => {
  const cpi: CalendarEvent = { kind: 'cpi', label: 'CPI 08:30 ET', t: NOW + 20 * 60_000, scope: 'market' };
  const earnings: CalendarEvent = {
    kind: 'earnings',
    label: 'MSFT earnings',
    t: NOW + 20 * 60 * 60_000,
    scope: 'ticker',
    symbol: 'MSFT',
  };

  it('blocks inside the macro window', () => {
    const flags = evaluateEvents([cpi], 'MSFT', NOW, GUARD);
    expect(flags[0]?.blocking).toBe(true);
    expect(flags[0]?.minutesUntil).toBe(20);
  });

  it('does not block outside the macro window', () => {
    const far = { ...cpi, t: NOW + 200 * 60_000 };
    expect(evaluateEvents([far], 'MSFT', NOW, GUARD)[0]?.blocking).toBe(false);
  });

  it('blocks after the release as well as before it', () => {
    const justPassed = { ...cpi, t: NOW - 10 * 60_000 };
    const flags = evaluateEvents([justPassed], 'MSFT', NOW, GUARD);
    expect(flags[0]?.blocking).toBe(true);
    expect(blockingReasons(flags)[0]).toContain('ago');
  });

  it('blocks a single stock ahead of its earnings', () => {
    expect(evaluateEvents([earnings], 'MSFT', NOW, GUARD)[0]?.blocking).toBe(true);
  });

  it('does not apply the earnings guard to an index ETF', () => {
    const spyEarnings = { ...earnings, symbol: 'SPY' };
    expect(evaluateEvents([spyEarnings], 'SPY', NOW, GUARD)[0]?.blocking).toBe(false);
  });

  it('still applies the macro guard to an index ETF', () => {
    expect(evaluateEvents([cpi], 'SPY', NOW, GUARD)[0]?.blocking).toBe(true);
  });

  it('ignores another ticker events', () => {
    const other = { ...earnings, symbol: 'AAPL' };
    expect(evaluateEvents([other], 'MSFT', NOW, GUARD)).toEqual([]);
  });
});

describe('parseCalendarJson', () => {
  it('parses well-formed entries', () => {
    const raw = JSON.stringify([
      { kind: 'cpi', label: 'CPI', when: '2024-03-12T12:30:00Z', scope: 'market' },
    ]);
    expect(parseCalendarJson(raw)).toHaveLength(1);
  });

  it('drops malformed entries loudly instead of trusting them', () => {
    const warnings: string[] = [];
    const raw = JSON.stringify([{ kind: 'cpi', when: 'not-a-date' }]);
    expect(parseCalendarJson(raw, (m) => warnings.push(String(m)))).toEqual([]);
    expect(warnings).toHaveLength(1);
  });

  it('survives invalid JSON', () => {
    expect(parseCalendarJson('{oops', () => {})).toEqual([]);
  });

  it('returns nothing when unset', () => {
    expect(parseCalendarJson(undefined)).toEqual([]);
  });
});

const headlines: Headline[] = [
  {
    id: 'h1',
    symbols: ['MSFT'],
    t: NOW - 5 * 60_000,
    source: 'Benzinga',
    title: 'Microsoft expands Azure capacity in Europe',
    url: 'https://example.com/1',
  },
  {
    id: 'h2',
    symbols: [],
    t: NOW - 20 * 60_000,
    source: 'Reuters',
    title: 'Fed officials split on timing of rate cuts',
    url: 'https://example.com/2',
  },
  {
    id: 'h3',
    symbols: ['AAPL'],
    t: NOW - 30 * 60_000,
    source: 'Benzinga',
    title: 'Apple supplier raises guidance',
    url: 'https://example.com/3',
  },
];

describe('buildContext', () => {
  const news = new StaticNewsFeed(headlines);
  const calendar = new StaticEventCalendar([
    { kind: 'cpi', label: 'CPI 08:30 ET', t: NOW + 15 * 60_000, scope: 'market' },
  ]);

  it('gives a single stock both its own headlines and the macro tape', async () => {
    const context = await buildContext({
      symbol: 'MSFT',
      now: NOW,
      regimeBars: { spy: up, qqq: up, xlk: up },
      news,
      calendar,
      guard: GUARD,
    });
    const ids = context.headlines.map((h) => h.id);
    expect(ids).toContain('h1');
    expect(ids).toContain('h2');
    expect(ids).not.toContain('h3');
  });

  it('gives an index ETF only the macro tape', async () => {
    const context = await buildContext({
      symbol: 'SPY',
      now: NOW,
      regimeBars: { spy: up, qqq: up, xlk: up },
      news,
      calendar,
      guard: GUARD,
    });
    expect(context.headlines.map((h) => h.id)).toEqual(['h2']);
  });

  it('blocks entries when an event window is open', async () => {
    const context = await buildContext({
      symbol: 'SPY',
      now: NOW,
      regimeBars: { spy: up },
      news,
      calendar,
      guard: GUARD,
    });
    expect(context.entriesBlocked).toBe(true);
    expect(context.blockReasons[0]).toContain('CPI');
  });

  it('does not block on a quiet calendar', async () => {
    const context = await buildContext({
      symbol: 'MSFT',
      now: NOW,
      regimeBars: { spy: up },
      news,
      calendar: new StaticEventCalendar([]),
      guard: GUARD,
    });
    expect(context.entriesBlocked).toBe(false);
  });

  it('produces a prompt payload with no URLs and relative timestamps', async () => {
    const context = await buildContext({
      symbol: 'MSFT',
      now: NOW,
      regimeBars: { spy: up, qqq: up, xlk: up },
      news,
      calendar,
      guard: GUARD,
    });
    const payload = contextForPrompt(context);
    expect(JSON.stringify(payload)).not.toContain('https://');
    expect((payload.headlines as Array<{ minutes_ago: number }>)[0]?.minutes_ago).toBe(5);
    expect(payload.regime).toBe('risk_on');
  });
});
