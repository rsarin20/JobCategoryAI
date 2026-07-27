import type { EventFlag, EventKind } from '@/lib/types';
import { newsPolicy } from '@/lib/config/instruments';

/**
 * Event calendar guard.
 *
 * The single highest-value rule in the whole system: a 1:3 momentum setup entered 4 minutes before
 * CPI is not a trade, it is a coin flip with a stop attached. New entries are refused inside the
 * window around a scheduled event; nothing here closes or manages an existing position, because the
 * app never has one.
 */

export interface CalendarEvent {
  kind: EventKind;
  label: string;
  /** Epoch ms of the release/report. */
  t: number;
  scope: 'ticker' | 'market';
  symbol?: string;
}

export interface EventCalendar {
  readonly name: string;
  getEvents(symbols: string[], now: number): Promise<CalendarEvent[]>;
}

export interface GuardConfig {
  /** Minutes either side of a macro release where new entries are refused. */
  blackoutMin: number;
  /** Days before/after an earnings report where new entries in that ticker are refused. */
  earningsBlackoutDays: number;
}

/**
 * Turns raw calendar entries into flags with a blocking decision for `symbol`.
 * Pure — the caller supplies `now`, so this is trivially testable and replayable in the backtest.
 */
export function evaluateEvents(
  events: CalendarEvent[],
  symbol: string,
  now: number,
  config: GuardConfig,
): EventFlag[] {
  const policy = newsPolicy(symbol);
  const target = symbol.toUpperCase();

  return events
    .filter((event) => event.scope === 'market' || (event.symbol ?? '').toUpperCase() === target)
    .map((event) => {
      const minutesUntil = Math.round((event.t - now) / 60_000);
      const blocking = isBlocking(event, minutesUntil, config, policy.earningsGuard);
      return {
        kind: event.kind,
        label: event.label,
        t: event.t,
        scope: event.scope,
        symbol: event.symbol,
        minutesUntil,
        blocking,
      } satisfies EventFlag;
    })
    .sort((a, b) => Math.abs(a.minutesUntil) - Math.abs(b.minutesUntil));
}

function isBlocking(
  event: CalendarEvent,
  minutesUntil: number,
  config: GuardConfig,
  earningsGuard: boolean,
): boolean {
  if (event.kind === 'earnings') {
    // An index ETF has no earnings of its own, and a component's report is not its event.
    if (!earningsGuard) return false;
    const days = Math.abs(minutesUntil) / (60 * 24);
    return days <= config.earningsBlackoutDays;
  }
  return Math.abs(minutesUntil) <= config.blackoutMin;
}

export function blockingReasons(flags: EventFlag[]): string[] {
  return flags
    .filter((f) => f.blocking)
    .map((f) =>
      f.minutesUntil >= 0
        ? `${f.label} in ${formatDelta(f.minutesUntil)} — no new entries`
        : `${f.label} ${formatDelta(-f.minutesUntil)} ago — no new entries`,
    );
}

function formatDelta(minutes: number): string {
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)}h`;
  return `${Math.round(minutes / (60 * 24))}d`;
}

/**
 * Calendar backed by a static list. Populate from `EVENT_CALENDAR_JSON` (a JSON array of
 * CalendarEvent with ISO `when` instead of `t`) or pass entries directly in tests.
 *
 * A hand-maintained calendar is a deliberate v1 choice: a wrong earnings date is far more damaging
 * than a missing one, and a paid calendar API can implement this same interface later.
 */
export class StaticEventCalendar implements EventCalendar {
  readonly name = 'static-calendar';

  constructor(private readonly events: CalendarEvent[]) {}

  async getEvents(symbols: string[], _now: number): Promise<CalendarEvent[]> {
    const wanted = symbols.map((s) => s.toUpperCase());
    return this.events.filter(
      (event) => event.scope === 'market' || wanted.includes((event.symbol ?? '').toUpperCase()),
    );
  }
}

interface RawCalendarEntry {
  kind: EventKind;
  label: string;
  when: string;
  scope: 'ticker' | 'market';
  symbol?: string;
}

/** Parses `EVENT_CALENDAR_JSON`. A malformed entry is dropped loudly rather than silently trusted. */
export function parseCalendarJson(raw: string | undefined, log = console.warn): CalendarEvent[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log('EVENT_CALENDAR_JSON is not valid JSON — event guard has no scheduled events');
    return [];
  }
  if (!Array.isArray(parsed)) {
    log('EVENT_CALENDAR_JSON must be an array');
    return [];
  }
  const out: CalendarEvent[] = [];
  for (const entry of parsed as RawCalendarEntry[]) {
    const t = Date.parse(entry?.when ?? '');
    if (!entry?.label || !entry?.kind || Number.isNaN(t)) {
      log(`Dropping malformed calendar entry: ${JSON.stringify(entry)}`);
      continue;
    }
    out.push({
      kind: entry.kind,
      label: entry.label,
      t,
      scope: entry.scope === 'ticker' ? 'ticker' : 'market',
      symbol: entry.symbol,
    });
  }
  return out;
}
