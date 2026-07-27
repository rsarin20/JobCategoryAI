'use client';

import { useEffect, useState } from 'react';
import type { Recommendation } from '@/lib/types';
import { MiniChart } from './MiniChart';
import { SETUP_LABELS, VALIDITY_STYLES, clockEt, countdown, dollars, money, ticketText } from './format';

/**
 * The hero. Everything here answers one question in about two seconds: copy this trade, or not?
 *
 * There is no submit button, and there never will be one — the only actions are copy, mark
 * reviewed, and dismiss.
 */
export function RecommendationCard({
  recommendation,
  now,
  disabled,
  disabledReason,
  onAction,
}: {
  recommendation: Recommendation;
  now: number;
  disabled?: boolean;
  disabledReason?: string;
  onAction: (id: string, action: 'reviewed' | 'dismissed' | 'copied') => void;
}) {
  const { ticket } = recommendation;
  const long = ticket.action === 'BUY';
  const side = long ? 'long' : 'short';
  const validity = VALIDITY_STYLES[recommendation.validity];
  const [copied, setCopied] = useState(false);
  const [remaining, setRemaining] = useState(() => Math.max(0, Math.round((recommendation.expiresAt - now) / 1000)));

  useEffect(() => {
    setRemaining(Math.max(0, Math.round((recommendation.expiresAt - Date.now()) / 1000)));
    const timer = setInterval(() => {
      setRemaining(Math.max(0, Math.round((recommendation.expiresAt - Date.now()) / 1000)));
    }, 1000);
    return () => clearInterval(timer);
  }, [recommendation.expiresAt]);

  const oneR = Math.abs(ticket.entry - ticket.stop);
  const scaleOutPrice = ticket.scale_out[0]
    ? long
      ? ticket.entry + oneR * ticket.scale_out[0].at_R
      : ticket.entry - oneR * ticket.scale_out[0].at_R
    : null;

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(ticketText(recommendation));
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
      onAction(recommendation.id, 'copied');
    } catch {
      setCopied(false);
    }
  };

  return (
    <article
      className={`rounded-xl border bg-ink-900 ${
        disabled ? 'border-ink-700 opacity-60' : long ? 'border-long-500/40' : 'border-short-500/40'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-ink-700 px-5 py-4">
        <div className="flex items-baseline gap-3">
          <span className={`text-3xl font-bold tracking-tight ${long ? 'text-long-400' : 'text-short-400'}`}>
            {ticket.action}
          </span>
          <span className="text-3xl font-bold tracking-tight">{ticket.ticker}</span>
          <span className="text-sm text-ink-400">
            {SETUP_LABELS[recommendation.setup] ?? recommendation.setup} · {clockEt(recommendation.createdAt)} ET
          </span>
        </div>
        <div className="flex items-center gap-3">
          <span className={`rounded border px-2.5 py-1 text-xs font-semibold ${validity.className}`}>
            {validity.label}
          </span>
          {validity.actionable && (
            <span className={`tabular text-sm ${remaining < 120 ? 'text-warn-400' : 'text-ink-400'}`}>
              {countdown(remaining)}
            </span>
          )}
        </div>
      </div>

      {disabled && (
        <p className="border-b border-ink-700 bg-ink-800 px-5 py-2 text-sm text-warn-400">{disabledReason}</p>
      )}

      <div className="grid gap-5 px-5 py-4 lg:grid-cols-[minmax(0,1fr)_320px]">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Cell label="Entry" value={money(ticket.entry)} />
            <Cell label="Stop" value={money(ticket.stop)} tone="short" />
            <Cell label="Target" value={money(ticket.target)} tone="long" />
            <Cell label="Shares" value={String(ticket.size_shares)} />
          </div>

          <RRBar
            rr={ticket.rr_ratio}
            risk={recommendation.dollarRisk}
            reward={recommendation.dollarReward}
            long={long}
          />

          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span className="rounded-full border border-ink-600 bg-ink-800 px-3 py-1 text-ink-200">
              {ticket.scale_out.length > 0 && scaleOutPrice !== null
                ? `${ticket.scale_out[0]?.pct}% @ ${ticket.scale_out[0]?.at_R}R (${money(scaleOutPrice)}) → stop to breakeven → runner to ${ticket.rr_ratio}R`
                : 'no scale-out plan'}
            </span>
          </div>

          <div className="flex items-center gap-3">
            <ConfidenceMeter value={ticket.confidence} />
            <p className="flex-1 text-sm text-ink-200">{ticket.rationale}</p>
          </div>

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={copy}
              disabled={disabled}
              className="rounded-lg bg-ink-50 px-4 py-2 text-sm font-semibold text-ink-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-40"
            >
              {copied ? 'Copied' : 'Copy ticket'}
            </button>
            <button
              type="button"
              onClick={() => onAction(recommendation.id, 'reviewed')}
              className="rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-200 transition hover:border-ink-400 hover:text-ink-50"
            >
              Mark reviewed
            </button>
            <button
              type="button"
              onClick={() => onAction(recommendation.id, 'dismissed')}
              className="rounded-lg border border-ink-600 px-4 py-2 text-sm text-ink-400 transition hover:border-ink-400 hover:text-ink-200"
            >
              Dismiss
            </button>
          </div>
        </div>

        <div className="space-y-3">
          <MiniChart bars={recommendation.chart} entry={ticket.entry} stop={ticket.stop} target={ticket.target} side={side} />
          <dl className="space-y-1 text-xs text-ink-400">
            <Row term="Regime" value={ticket.regime.replace('_', ' ')} />
            <Row term="News basis" value={ticket.news_basis} />
            <Row term="Invalidation" value={ticket.invalidation} />
          </dl>
        </div>
      </div>

      <WhyNow recommendation={recommendation} />

      <p className="border-t border-ink-700 px-5 py-2 text-xs text-ink-400">
        Recommendation only — nothing is submitted anywhere. DAY order; flatten before the close.
      </p>
    </article>
  );
}

function Cell({ label, value, tone }: { label: string; value: string; tone?: 'long' | 'short' }) {
  const colour = tone === 'long' ? 'text-long-400' : tone === 'short' ? 'text-short-400' : 'text-ink-50';
  return (
    <div className="rounded-lg border border-ink-700 bg-ink-800 px-3 py-2">
      <div className="text-xs uppercase tracking-wide text-ink-400">{label}</div>
      <div className={`tabular text-2xl font-semibold ${colour}`}>{value}</div>
    </div>
  );
}

/** One red risk unit against N green reward units, with the dollars spelled out. */
function RRBar({ rr, risk, reward, long }: { rr: number; risk: number; reward: number; long: boolean }) {
  const rewardUnits = Math.max(1, rr);
  const total = 1 + rewardUnits;
  return (
    <div>
      <div className="mb-1 flex items-baseline justify-between text-sm">
        <span className="text-ink-400">
          Risk <span className="tabular text-short-400">{dollars(risk)}</span> · Reward{' '}
          <span className="tabular text-long-400">{dollars(reward)}</span>
        </span>
        <span className="tabular font-semibold">{rr.toFixed(1)}:1</span>
      </div>
      <div className="flex h-3 overflow-hidden rounded-full">
        <div className="bg-short-500" style={{ width: `${(1 / total) * 100}%` }} />
        <div className={long ? 'bg-long-500' : 'bg-long-500/80'} style={{ width: `${(rewardUnits / total) * 100}%` }} />
      </div>
    </div>
  );
}

function ConfidenceMeter({ value }: { value: number }) {
  return (
    <div className="w-24 shrink-0">
      <div className="text-xs text-ink-400">Confidence</div>
      <div className="mt-1 h-1.5 w-full overflow-hidden rounded-full bg-ink-700">
        <div className="h-full rounded-full bg-ink-200" style={{ width: `${Math.round(value * 100)}%` }} />
      </div>
      <div className="tabular mt-1 text-xs text-ink-200">{Math.round(value * 100)}%</div>
    </div>
  );
}

function Row({ term, value }: { term: string; value: string }) {
  return (
    <div className="flex gap-2">
      <dt className="w-20 shrink-0 text-ink-400">{term}</dt>
      <dd className="flex-1 text-ink-200">{value}</dd>
    </div>
  );
}

function WhyNow({ recommendation }: { recommendation: Recommendation }) {
  const signal = recommendation.signals[0];
  return (
    <details className="border-t border-ink-700 px-5 py-3">
      <summary className="cursor-pointer text-sm text-ink-400 hover:text-ink-200">Why now</summary>
      <div className="mt-3 space-y-3 text-sm">
        {signal && (
          <div>
            <div className="text-xs uppercase tracking-wide text-ink-400">Signals that fired</div>
            <ul className="mt-1 space-y-0.5">
              {Object.entries(signal.evidence).map(([key, value]) => (
                <li key={key} className="tabular text-ink-200">
                  {key.replace(/_/g, ' ')}: {String(value)}
                </li>
              ))}
            </ul>
          </div>
        )}
        {recommendation.eventLabels.length > 0 && (
          <div>
            <div className="text-xs uppercase tracking-wide text-ink-400">Calendar</div>
            <p className="text-ink-200">{recommendation.eventLabels.join(' · ')}</p>
          </div>
        )}
        {recommendation.adjustments.length > 0 && (
          <div>
            <div className="text-xs uppercase tracking-wide text-warn-400">Risk layer overrode the model</div>
            <ul className="mt-1 space-y-0.5">
              {recommendation.adjustments.map((adjustment) => (
                <li key={adjustment.field} className="text-ink-200">
                  <span className="tabular">
                    {adjustment.field}: {String(adjustment.from)} → {String(adjustment.to)}
                  </span>{' '}
                  <span className="text-ink-400">({adjustment.reason})</span>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
    </details>
  );
}
