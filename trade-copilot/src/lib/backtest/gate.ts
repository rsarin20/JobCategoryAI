import type { SetupId } from '@/lib/types';
import approvals from '@/data/approvals.json';

/**
 * The Phase 8 gate, applied at render time.
 *
 * `src/data/approvals.json` is written by `npm run backtest`. A setup with no entry, or one whose
 * entry is false, is NOT shown as an actionable recommendation — it is held back with the reason
 * visible. Shipping an unvalidated setup is how a co-pilot turns into an expensive random number
 * generator, so the default (an empty approvals file) shows nothing.
 */

interface ApprovalShape {
  generatedAt?: string;
  symbol?: string;
  targetR?: number;
  sessions?: number;
  approved?: Record<string, boolean>;
  stats?: Record<string, { trades: number; expectancyR: number; targetHitRate: number }>;
}

const data = approvals as unknown as ApprovalShape;

export function isSetupApproved(setup: SetupId): boolean {
  return data.approved?.[setup] === true;
}

export function approvalSummary(setup: SetupId): string {
  const stats = data.stats?.[setup];
  if (!stats) return 'no backtest attached';
  if (!isSetupApproved(setup)) {
    return `backtest: ${stats.trades} trades, ${stats.expectancyR}R expectancy — below the gate`;
  }
  return `backtest: ${stats.trades} trades, ${stats.expectancyR}R expectancy, ${(stats.targetHitRate * 100).toFixed(0)}% target hit rate`;
}

export function backtestGeneratedAt(): string | null {
  return data.generatedAt ?? null;
}

export function anySetupApproved(): boolean {
  return Object.values(data.approved ?? {}).some(Boolean);
}
