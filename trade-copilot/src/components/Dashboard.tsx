'use client';

import { useCallback, useEffect, useState } from 'react';
import type { DashboardPayload } from '@/lib/server/dashboard';
import { RiskBanner } from './RiskBanner';
import { ContextStrip } from './ContextStrip';
import { RecommendationCard } from './RecommendationCard';
import { WatchlistTiles } from './WatchlistTiles';
import { HistoryLog } from './HistoryLog';

const POLL_MS = 15_000;

/**
 * Decision-first shell. One active recommendation is in focus at a time; everything else collapses
 * below it.
 *
 * The client holds no keys and computes no risk numbers — it renders the server's payload and posts
 * the human's decision back.
 */
export function Dashboard({ initial }: { initial: DashboardPayload }) {
  const [state, setState] = useState(initial);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const response = await fetch('/api/state', { cache: 'no-store' });
      if (!response.ok) throw new Error(`state ${response.status}`);
      setState((await response.json()) as DashboardPayload);
      setError(null);
    } catch (cause) {
      setError((cause as Error).message);
    }
  }, []);

  useEffect(() => {
    const timer = setInterval(refresh, POLL_MS);
    return () => clearInterval(timer);
  }, [refresh]);

  const act = useCallback(
    async (id: string, action: 'reviewed' | 'dismissed' | 'copied') => {
      await fetch(`/api/recommendations/${id}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ action }),
      }).catch(() => undefined);
      if (action !== 'copied') await refresh();
    },
    [refresh],
  );

  const blocked = state.session.sessionStatus === 'BLOCKED';
  const [primary, ...secondary] = state.active;

  return (
    <div className="min-h-screen">
      <RiskBanner
        session={state.session}
        blockReasons={state.blockReasons}
        minutesToClose={state.minutesToClose}
      />
      <ContextStrip regime={state.regime} headlines={state.headlines} events={state.events} />

      <main className="mx-auto max-w-6xl space-y-8 px-5 py-6">
        {state.minutesToClose > 0 && state.minutesToClose <= 20 && (
          <p className="rounded-lg border border-warn-500/40 bg-warn-500/10 px-4 py-3 text-sm text-warn-400">
            {state.minutesToClose} minutes to the close — this system is DAY-only. Flatten anything you took.
          </p>
        )}

        <section className="space-y-4">
          <h2 className="text-xs font-semibold uppercase tracking-wider text-ink-400">Active recommendation</h2>

          {primary ? (
            <RecommendationCard
              recommendation={primary}
              now={state.now}
              disabled={blocked}
              disabledReason={blocked ? 'Session closed for new risk — this card is inactive.' : undefined}
              onAction={act}
            />
          ) : (
            <p className="rounded-lg border border-ink-700 bg-ink-900 px-4 py-8 text-center text-sm text-ink-400">
              {blocked
                ? 'Session closed for new risk. Nothing further today.'
                : 'No setup has triggered. Standing aside is the default state, not a failure.'}
            </p>
          )}

          {secondary.length > 0 && (
            <details className="rounded-lg border border-ink-700 bg-ink-900 px-4 py-3">
              <summary className="cursor-pointer text-sm text-ink-400">
                {secondary.length} other live recommendation{secondary.length > 1 ? 's' : ''}
              </summary>
              <div className="mt-4 space-y-4">
                {secondary.map((recommendation) => (
                  <RecommendationCard
                    key={recommendation.id}
                    recommendation={recommendation}
                    now={state.now}
                    disabled={blocked}
                    onAction={act}
                  />
                ))}
              </div>
            </details>
          )}
        </section>

        {state.withheld.length > 0 && (
          <section className="rounded-lg border border-warn-500/40 bg-warn-500/5 px-4 py-3">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-warn-400">
              Held back — no passing backtest
            </h2>
            <ul className="mt-2 space-y-1 text-sm text-ink-200">
              {state.withheld.map(({ recommendation, reason }) => (
                <li key={recommendation.id}>
                  <span className="font-medium">
                    {recommendation.ticket.action} {recommendation.symbol}
                  </span>{' '}
                  <span className="text-ink-400">
                    ({recommendation.setup}) — {reason}
                  </span>
                </li>
              ))}
            </ul>
            <p className="mt-2 text-xs text-ink-400">
              A setup only becomes actionable once <code>npm run backtest</code> shows positive expectancy at its R
              target over a real sample.
            </p>
          </section>
        )}

        <WatchlistTiles tiles={state.tiles} />
        <HistoryLog recommendations={state.history} />

        {(state.providerErrors.length > 0 || error) && (
          <section className="rounded-lg border border-short-500/40 bg-short-500/5 px-4 py-3 text-sm text-short-400">
            <h2 className="font-semibold">Data problems</h2>
            <ul className="mt-1 space-y-0.5">
              {state.providerErrors.map((message) => (
                <li key={message}>{message}</li>
              ))}
              {error && <li>dashboard refresh: {error}</li>}
            </ul>
          </section>
        )}

        <footer className="border-t border-ink-800 pt-4 text-xs text-ink-400">
          Recommendation-only. This application has no broker connection and cannot place, amend or cancel an
          order. Outputs are hypotheses, not validated alpha — paper-trade first and measure the realized R.
        </footer>
      </main>
    </div>
  );
}
