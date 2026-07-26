import type { EventFlag, Headline, RegimeSnapshot, TrendSnapshot } from '@/lib/types';
import { clockEt, pct } from './format';

/** Market context strip: regime, index trends, VIX, event badges and the flagged headline row. */
export function ContextStrip({
  regime,
  headlines,
  events,
}: {
  regime: RegimeSnapshot;
  headlines: Headline[];
  events: EventFlag[];
}) {
  const style = REGIME_STYLE[regime.regime];

  return (
    <section className="border-b border-ink-700 bg-ink-900">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center gap-x-6 gap-y-3 px-5 py-3">
        <span className={`rounded-full border px-3 py-1 text-xs font-semibold tracking-wide ${style}`}>
          {regime.regime.replace('_', ' ').toUpperCase()}
        </span>

        <div className="flex items-center gap-4">
          {[regime.spy, regime.qqq, regime.xlk].map((trend, index) =>
            trend ? <TrendPill key={trend.symbol} trend={trend} /> : <MissingPill key={index} />,
          )}
        </div>

        {regime.vix !== null && (
          <span className="text-sm text-ink-400">
            VIX <span className="tabular text-ink-50">{regime.vix.toFixed(1)}</span>
          </span>
        )}

        <div className="flex flex-wrap items-center gap-2">
          {events.map((event) => (
            <span
              key={`${event.label}-${event.t}`}
              className={`rounded border px-2 py-0.5 text-xs ${
                event.blocking
                  ? 'border-short-500/40 bg-short-500/10 text-short-400'
                  : 'border-warn-500/40 bg-warn-500/10 text-warn-400'
              }`}
            >
              {event.label} · {formatUntil(event.minutesUntil)}
            </span>
          ))}
        </div>
      </div>

      {headlines.length > 0 && (
        <div className="border-t border-ink-800">
          <div className="mx-auto flex max-w-6xl gap-6 overflow-x-auto px-5 py-2 text-sm">
            {headlines.map((headline) => (
              <a
                key={headline.id}
                href={headline.url}
                target="_blank"
                rel="noreferrer noopener"
                className="whitespace-nowrap text-ink-200 hover:text-ink-50"
              >
                <span className="tabular text-ink-400">{clockEt(headline.t)}</span>{' '}
                <span className="text-ink-400">{headline.source}</span> · {headline.title}
              </a>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function TrendPill({ trend }: { trend: TrendSnapshot }) {
  const arrow = trend.direction > 0 ? '▲' : trend.direction < 0 ? '▼' : '◆';
  const tone =
    trend.direction > 0 ? 'text-long-400' : trend.direction < 0 ? 'text-short-400' : 'text-ink-400';
  return (
    <span className="text-sm">
      <span className="text-ink-400">{trend.symbol}</span>{' '}
      <span className={tone}>{arrow}</span>{' '}
      <span className="tabular text-ink-200">{pct(trend.changePct)}</span>
    </span>
  );
}

function MissingPill() {
  return <span className="text-sm text-ink-400">— no data</span>;
}

function formatUntil(minutes: number): string {
  const abs = Math.abs(minutes);
  const text = abs < 60 ? `${abs}m` : abs < 60 * 24 ? `${Math.round(abs / 60)}h` : `${Math.round(abs / 1440)}d`;
  return minutes >= 0 ? `in ${text}` : `${text} ago`;
}

const REGIME_STYLE: Record<RegimeSnapshot['regime'], string> = {
  risk_on: 'border-long-500/40 bg-long-500/15 text-long-400',
  neutral: 'border-ink-600 bg-ink-700 text-ink-200',
  risk_off: 'border-short-500/40 bg-short-500/15 text-short-400',
};
