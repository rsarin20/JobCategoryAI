/**
 * All session logic is expressed in US Eastern wall-clock time, derived from UTC epoch ms via the
 * IANA database. Never hardcode a UTC offset — it breaks twice a year.
 */

const ET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

export interface EtParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  /** Minutes since ET midnight. */
  minuteOfDay: number;
  /** YYYY-MM-DD */
  dateKey: string;
  /** 0 = Sunday */
  weekday: number;
}

/**
 * Memo keyed by whole minutes.
 *
 * `Intl.formatToParts` costs microseconds, and the indicators call this once per bar per pass — a
 * multi-session backtest makes tens of millions of calls, which dominated the run time before this
 * cache existed. Bars land on exact minute boundaries, so only those are cached (a mid-minute
 * `now` is computed fresh rather than snapping to the wrong second).
 */
const PARTS_CACHE = new Map<number, EtParts>();
const PARTS_CACHE_LIMIT = 250_000;

export function etParts(ms: number): EtParts {
  if (ms % 60_000 === 0) {
    const minute = ms / 60_000;
    const cached = PARTS_CACHE.get(minute);
    if (cached) return cached;
    const computed = computeEtParts(ms);
    if (PARTS_CACHE.size >= PARTS_CACHE_LIMIT) PARTS_CACHE.clear();
    PARTS_CACHE.set(minute, computed);
    return computed;
  }
  return computeEtParts(ms);
}

function computeEtParts(ms: number): EtParts {
  const parts = ET_FORMATTER.formatToParts(new Date(ms));
  const get = (type: string): number => Number(parts.find((p) => p.type === type)?.value ?? '0');
  const year = get('year');
  const month = get('month');
  const day = get('day');
  // ET midnight renders as hour 24 in some ICU builds.
  const hour = get('hour') % 24;
  const minute = get('minute');
  const second = get('second');
  const dateKey = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    year,
    month,
    day,
    hour,
    minute,
    second,
    minuteOfDay: hour * 60 + minute,
    dateKey,
    weekday: new Date(`${dateKey}T12:00:00Z`).getUTCDay(),
  };
}

export const MARKET_OPEN_MIN = 9 * 60 + 30; // 09:30 ET
export const MARKET_CLOSE_MIN = 16 * 60; // 16:00 ET

export function sessionDateKey(ms: number): string {
  return etParts(ms).dateKey;
}

/** Minutes since the 09:30 ET open. Negative before the open, > 390 after the close. */
export function minutesSinceOpen(ms: number): number {
  return etParts(ms).minuteOfDay - MARKET_OPEN_MIN;
}

export function minutesToClose(ms: number): number {
  return MARKET_CLOSE_MIN - etParts(ms).minuteOfDay;
}

/** Weekday + regular trading hours. Does not know about market holidays — the data feed does: a
 * holiday simply produces no bars, and the tick no-ops for want of fresh data. */
export function isRegularSession(ms: number): boolean {
  const p = etParts(ms);
  if (p.weekday === 0 || p.weekday === 6) return false;
  return p.minuteOfDay >= MARKET_OPEN_MIN && p.minuteOfDay < MARKET_CLOSE_MIN;
}

/** Epoch ms for a given ET wall-clock time on the ET date of `ms`. */
export function etTimeOnSameDay(ms: number, hour: number, minute: number): number {
  const { dateKey } = etParts(ms);
  // Binary-search-free approach: guess with a fixed offset then correct using the actual ET render.
  let guess = Date.parse(`${dateKey}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00Z`);
  for (let i = 0; i < 3; i += 1) {
    const p = etParts(guess);
    const deltaMin = hour * 60 + minute - p.minuteOfDay;
    if (deltaMin === 0 && p.dateKey === dateKey) break;
    guess += deltaMin * 60_000;
  }
  return guess;
}

export function formatEt(ms: number): string {
  const p = etParts(ms);
  return `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')} ET`;
}
