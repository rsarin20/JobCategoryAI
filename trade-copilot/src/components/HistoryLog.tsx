import type { Recommendation } from '@/lib/types';
import { SETUP_LABELS, clockEt, money } from './format';

/**
 * Every recommendation the session produced, with its reviewed/dismissed state and the hypothetical
 * R it would have returned. This is the honest scoreboard — the one that tells you whether the
 * live 3R hit rate matches the backtest.
 */
export function HistoryLog({ recommendations }: { recommendations: Recommendation[] }) {
  if (recommendations.length === 0) {
    return (
      <section>
        <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-400">Session log</h2>
        <p className="rounded-lg border border-ink-700 bg-ink-900 px-4 py-6 text-center text-sm text-ink-400">
          No recommendations yet today.
        </p>
      </section>
    );
  }

  const total = recommendations.reduce((sum, r) => sum + (r.realizedR ?? 0), 0);

  return (
    <section>
      <div className="mb-2 flex items-baseline justify-between">
        <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Session log</h2>
        <span className="text-xs text-ink-400">
          hypothetical total{' '}
          <span className={`tabular ${total > 0 ? 'text-long-400' : total < 0 ? 'text-short-400' : ''}`}>
            {total > 0 ? '+' : ''}
            {total.toFixed(2)}R
          </span>
        </span>
      </div>

      <div className="overflow-x-auto rounded-lg border border-ink-700">
        <table className="w-full text-left text-sm">
          <thead className="bg-ink-800 text-xs uppercase tracking-wide text-ink-400">
            <tr>
              <th className="px-3 py-2 font-medium">Time</th>
              <th className="px-3 py-2 font-medium">Ticker</th>
              <th className="px-3 py-2 font-medium">Setup</th>
              <th className="px-3 py-2 text-right font-medium">Entry</th>
              <th className="px-3 py-2 text-right font-medium">Stop</th>
              <th className="px-3 py-2 text-right font-medium">Target</th>
              <th className="px-3 py-2 font-medium">State</th>
              <th className="px-3 py-2 text-right font-medium">R</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-800 bg-ink-900">
            {recommendations.map((r) => (
              <tr key={r.id}>
                <td className="tabular px-3 py-2 text-ink-400">{clockEt(r.createdAt)}</td>
                <td className="px-3 py-2">
                  <span className={r.ticket.action === 'BUY' ? 'text-long-400' : 'text-short-400'}>
                    {r.ticket.action}
                  </span>{' '}
                  {r.symbol}
                </td>
                <td className="px-3 py-2 text-ink-400">{SETUP_LABELS[r.setup] ?? r.setup}</td>
                <td className="tabular px-3 py-2 text-right">{money(r.ticket.entry)}</td>
                <td className="tabular px-3 py-2 text-right text-short-400">{money(r.ticket.stop)}</td>
                <td className="tabular px-3 py-2 text-right text-long-400">{money(r.ticket.target)}</td>
                <td className="px-3 py-2 text-ink-400">
                  {r.userState.toLowerCase()}
                  {r.outcome ? ` · ${r.outcome.replace(/_/g, ' ')}` : ''}
                </td>
                <td
                  className={`tabular px-3 py-2 text-right ${
                    (r.realizedR ?? 0) > 0 ? 'text-long-400' : (r.realizedR ?? 0) < 0 ? 'text-short-400' : 'text-ink-400'
                  }`}
                >
                  {r.realizedR === undefined ? '—' : `${r.realizedR > 0 ? '+' : ''}${r.realizedR.toFixed(2)}`}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="mt-2 text-xs text-ink-400">
        R is hypothetical: it assumes the ticket was taken exactly as written, with the stop assumed hit first
        whenever a bar spans both levels.
      </p>
    </section>
  );
}
