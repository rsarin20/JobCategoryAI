import type { RecommendationValidity } from '@/lib/types';

/** Formatting helpers shared by the dashboard components. Presentation only — no business rules. */

export function money(value: number, digits = 2): string {
  return value.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function dollars(value: number, digits = 0): string {
  return `$${money(Math.abs(value), digits)}`;
}

export function signed(value: number | null, digits = 2): string {
  if (value === null || Number.isNaN(value)) return '—';
  return `${value >= 0 ? '+' : '−'}${money(Math.abs(value), digits)}`;
}

export function pct(value: number | null, digits = 2): string {
  if (value === null || Number.isNaN(value)) return '—';
  return `${value >= 0 ? '+' : '−'}${money(Math.abs(value), digits)}%`;
}

export function clockEt(ms: number): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function countdown(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export interface ValidityStyle {
  label: string;
  className: string;
  actionable: boolean;
}

export const VALIDITY_STYLES: Record<RecommendationValidity, ValidityStyle> = {
  ENTRY_IN_RANGE: {
    label: 'ENTRY IN RANGE',
    className: 'bg-long-500/15 text-long-400 border-long-500/40',
    actionable: true,
  },
  PENDING: {
    label: 'WAITING FOR ENTRY',
    className: 'bg-warn-500/15 text-warn-400 border-warn-500/40',
    actionable: true,
  },
  MISSED: {
    label: 'PRICE MOVED — MISSED',
    className: 'bg-ink-700 text-ink-200 border-ink-600',
    actionable: false,
  },
  EXPIRED: {
    label: 'EXPIRED',
    className: 'bg-ink-700 text-ink-200 border-ink-600',
    actionable: false,
  },
  INVALIDATED: {
    label: 'INVALIDATED',
    className: 'bg-short-500/15 text-short-400 border-short-500/40',
    actionable: false,
  },
};

export const SETUP_LABELS: Record<string, string> = {
  opening_range_breakout: 'Opening range breakout',
  vwap_reclaim: 'VWAP reclaim',
  ema_pullback_continuation: 'EMA pullback continuation',
};

/** The clipboard payload — everything needed to key the order, nothing that could be mistaken for one. */
export function ticketText(rec: {
  ticket: { ticker: string; action: string; entry: number; stop: number; target: number; size_shares: number };
}): string {
  const t = rec.ticket;
  return [
    `${t.action} ${t.size_shares} ${t.ticker}`,
    `Entry  ${money(t.entry)}`,
    `Stop   ${money(t.stop)}`,
    `Target ${money(t.target)}`,
    'DAY — review before entering. This is a recommendation, not an order.',
  ].join('\n');
}
