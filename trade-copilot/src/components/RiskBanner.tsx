import type { SessionState } from '@/lib/types';
import { dollars } from './format';

/**
 * Sticky risk + session banner. Always visible, because the two numbers that decide whether you
 * should be trading at all are trades-used and budget-left — not the chart.
 */
export function RiskBanner({
  session,
  blockReasons,
  minutesToClose,
}: {
  session: SessionState;
  blockReasons: string[];
  minutesToClose: number;
}) {
  const { counters, maxTrades, dailyLossBudget, sessionStatus } = session;
  const used = counters.tradesRecommended;
  const spent = Math.min(counters.realizedLoss, dailyLossBudget);
  const remaining = Math.max(0, dailyLossBudget - spent);
  const spentPct = dailyLossBudget > 0 ? (spent / dailyLossBudget) * 100 : 0;

  const status = STATUS[sessionStatus];

  return (
    <header className="sticky top-0 z-30 border-b border-ink-700 bg-ink-900/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-8 gap-y-3 px-5 py-3">
        <div className="flex items-center gap-3">
          <span className={`rounded-full border px-3 py-1 text-xs font-semibold tracking-wide ${status.className}`}>
            {status.label}
          </span>
          <span className="text-sm text-ink-400">
            {minutesToClose > 0 && minutesToClose <= 390
              ? `${minutesToClose}m to close`
              : 'outside regular hours'}
          </span>
        </div>

        <div className="flex items-center gap-2 text-sm">
          <span className="text-ink-400">Trades</span>
          <span className="tabular font-semibold">
            {used}/{maxTrades}
          </span>
        </div>

        <div className="min-w-56 flex-1">
          <div className="mb-1 flex items-baseline justify-between text-sm">
            <span className="text-ink-400">Loss budget left</span>
            <span className="tabular font-semibold">
              {dollars(remaining)} <span className="text-ink-400">/ {dollars(dailyLossBudget)}</span>
            </span>
          </div>
          <div className="h-2 w-full overflow-hidden rounded-full bg-ink-700">
            <div
              className="h-full rounded-full bg-short-500 transition-[width] duration-500"
              style={{ width: `${Math.min(100, spentPct)}%` }}
            />
          </div>
        </div>

        <div className="flex items-center gap-2 text-sm">
          <span className="text-ink-400">Hypothetical</span>
          <span
            className={`tabular font-semibold ${counters.realizedR > 0 ? 'text-long-400' : counters.realizedR < 0 ? 'text-short-400' : ''}`}
          >
            {counters.realizedR > 0 ? '+' : ''}
            {counters.realizedR.toFixed(2)}R
          </span>
        </div>
      </div>

      {blockReasons.length > 0 && (
        <div className="border-t border-short-500/30 bg-short-500/10 px-5 py-2">
          <p className="mx-auto max-w-6xl text-sm text-short-400">
            <span className="font-semibold">Session closed for new risk — </span>
            {blockReasons.join(' · ')}
          </p>
        </div>
      )}
    </header>
  );
}

const STATUS: Record<SessionState['sessionStatus'], { label: string; className: string }> = {
  ACTIVE: { label: 'ACTIVE', className: 'border-long-500/40 bg-long-500/15 text-long-400' },
  WINDING_DOWN: { label: 'WINDING DOWN', className: 'border-warn-500/40 bg-warn-500/15 text-warn-400' },
  BLOCKED: { label: 'BLOCKED — daily stop', className: 'border-short-500/40 bg-short-500/15 text-short-400' },
  PRE_OPEN: { label: 'PRE-OPEN', className: 'border-ink-600 bg-ink-700 text-ink-200' },
  CLOSED: { label: 'CLOSED', className: 'border-ink-600 bg-ink-700 text-ink-200' },
};
