/**
 * Converts IBKR `get_price_history` responses into the `{ SYMBOL: Bar[] }` shape the backtest
 * harness consumes.
 *
 *   npx tsx scripts/convert-ibkr.ts MSFT=/path/msft.json SPY=/path/spy.json --out fixtures/real.json
 *
 * IBKR returns columnar arrays (time/open/high/low/close/volume) rather than an array of bars, and
 * timestamps as ISO strings rather than epoch ms. Everything downstream expects `Bar`, so the
 * translation lives here rather than leaking a provider's wire format into the engine.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Bar } from '../src/lib/types';

interface IbkrChart {
  chart_step: number;
  chart_start: string;
  chart_end: string;
  time: string[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume: number[];
}

function toBars(chart: IbkrChart, symbol: string): Bar[] {
  if (chart.chart_step !== 60) {
    throw new Error(`${symbol}: expected 60-second bars, got chart_step=${chart.chart_step}`);
  }
  const bars: Bar[] = [];
  for (let i = 0; i < chart.time.length; i += 1) {
    const t = Date.parse(chart.time[i] as string);
    const o = chart.open[i];
    const h = chart.high[i];
    const l = chart.low[i];
    const c = chart.close[i];
    const v = chart.volume[i];
    if (
      Number.isNaN(t) ||
      o === undefined ||
      h === undefined ||
      l === undefined ||
      c === undefined ||
      v === undefined
    ) {
      throw new Error(`${symbol}: incomplete bar at index ${i} — refusing to interpolate market data`);
    }
    // A bar whose high is below its low, or whose close sits outside the range, is corrupt.
    if (h < l || c > h || c < l || o > h || o < l) {
      throw new Error(`${symbol}: inconsistent OHLC at ${chart.time[i]} (o=${o} h=${h} l=${l} c=${c})`);
    }
    bars.push({ t, o, h, l, c, v });
  }
  bars.sort((a, b) => a.t - b.t);
  return bars;
}

function main(): void {
  const argv = process.argv.slice(2);
  const outIndex = argv.indexOf('--out');
  const out = outIndex >= 0 ? argv[outIndex + 1] : 'fixtures/real-bars.json';
  if (!out) throw new Error('--out requires a path');

  const pairs = argv.filter((arg) => arg.includes('=') && !arg.startsWith('--'));
  if (pairs.length === 0) throw new Error('pass at least one SYMBOL=/path/to/response.json');

  const bySymbol: Record<string, Bar[]> = {};
  for (const pair of pairs) {
    const [symbol, path] = pair.split('=') as [string, string];
    const chart = JSON.parse(readFileSync(path, 'utf8')) as IbkrChart;
    const bars = toBars(chart, symbol);
    bySymbol[symbol.toUpperCase()] = bars;

    const sessions = new Set(bars.map((b) => new Date(b.t).toISOString().slice(0, 10)));
    console.log(
      `${symbol}: ${bars.length} bars, ${sessions.size} session dates, ` +
        `${new Date(bars[0]?.t ?? 0).toISOString()} → ${new Date(bars[bars.length - 1]?.t ?? 0).toISOString()}`,
    );
  }

  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(bySymbol));
  console.log(`wrote ${out}`);
}

main();
