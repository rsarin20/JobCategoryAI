import type { Bar } from '@/lib/types';
import { vwap } from '@/lib/signals/indicators';

/**
 * Inline SVG candles with VWAP and the entry/stop/target levels drawn on.
 *
 * Hand-rolled rather than pulled from a charting library: this needs to render inside a card, in a
 * server component, with no client-side JS and no external asset. The card is a decision aid, not a
 * trading terminal.
 */
export function MiniChart({
  bars,
  entry,
  stop,
  target,
  side,
  height = 132,
}: {
  bars: Bar[];
  entry: number;
  stop: number;
  target: number;
  side: 'long' | 'short';
  height?: number;
}) {
  const window = bars.slice(Math.max(0, bars.length - 60));
  if (window.length < 2) {
    return <div className="h-32 rounded bg-ink-800 text-center text-xs leading-[8rem] text-ink-400">no bars</div>;
  }

  const vwapSeries = vwap(window);
  const width = 640;
  const padding = { top: 8, bottom: 8, right: 52 };

  const highs = window.map((b) => b.h);
  const lows = window.map((b) => b.l);
  const max = Math.max(...highs, entry, stop, target);
  const min = Math.min(...lows, entry, stop, target);
  const range = max - min || 1;

  const plotWidth = width - padding.right;
  const plotHeight = height - padding.top - padding.bottom;
  const y = (price: number): number => padding.top + ((max - price) / range) * plotHeight;
  const x = (index: number): number => (index / (window.length - 1 || 1)) * (plotWidth - 6) + 3;
  const barWidth = Math.max(1.5, (plotWidth / window.length) * 0.62);

  const vwapPath = vwapSeries
    .map((value, index) => (value === null ? null : `${index === 0 ? 'M' : 'L'}${x(index)},${y(value)}`))
    .filter((segment): segment is string => segment !== null)
    .join(' ');

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="h-33 w-full" role="img" aria-label="Recent price action">
      <Zone y1={y(entry)} y2={y(target)} className="fill-long-500/10" />
      <Zone y1={y(entry)} y2={y(stop)} className="fill-short-500/10" />

      {window.map((bar, index) => {
        const up = bar.c >= bar.o;
        const colour = up ? 'var(--color-long-500)' : 'var(--color-short-500)';
        const bodyTop = y(Math.max(bar.o, bar.c));
        const bodyHeight = Math.max(1, Math.abs(y(bar.o) - y(bar.c)));
        return (
          <g key={bar.t}>
            <line x1={x(index)} x2={x(index)} y1={y(bar.h)} y2={y(bar.l)} stroke={colour} strokeWidth={1} opacity={0.75} />
            <rect x={x(index) - barWidth / 2} y={bodyTop} width={barWidth} height={bodyHeight} fill={colour} opacity={0.9} />
          </g>
        );
      })}

      {vwapPath && <path d={vwapPath} fill="none" stroke="var(--color-ink-200)" strokeWidth={1} strokeDasharray="3 3" opacity={0.7} />}

      <Level y={y(target)} label={`T ${target.toFixed(2)}`} colour="var(--color-long-400)" width={plotWidth} />
      <Level y={y(entry)} label={`E ${entry.toFixed(2)}`} colour="var(--color-ink-50)" width={plotWidth} />
      <Level y={y(stop)} label={`S ${stop.toFixed(2)}`} colour="var(--color-short-400)" width={plotWidth} />

      <title>{`${side} setup — entry ${entry}, stop ${stop}, target ${target}`}</title>
    </svg>
  );
}

function Zone({ y1, y2, className }: { y1: number; y2: number; className: string }) {
  const top = Math.min(y1, y2);
  return <rect x={0} y={top} width="100%" height={Math.abs(y2 - y1)} className={className} />;
}

function Level({ y, label, colour, width }: { y: number; label: string; colour: string; width: number }) {
  return (
    <g>
      <line x1={0} x2={width} y1={y} y2={y} stroke={colour} strokeWidth={1} strokeDasharray="4 4" opacity={0.85} />
      <text x={width + 6} y={y + 3.5} fill={colour} fontSize={10} className="tabular">
        {label}
      </text>
    </g>
  );
}
