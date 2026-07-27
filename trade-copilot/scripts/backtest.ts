/**
 * Backtest CLI.
 *
 *   npm run backtest -- --symbol MSFT --days 30            # live Alpaca history (needs keys)
 *   npm run backtest -- --symbol SPY --days 30 --target-r 2
 *   npm run backtest -- --synthetic --sessions 40          # deterministic synthetic tape, no keys
 *   npm run backtest -- --bars fixtures/real-bars.json     # pre-fetched bars (see convert-ibkr.ts)
 *
 * Writes a markdown report to backtest-reports/ and updates src/data/approvals.json, which is what
 * the dashboard reads to decide whether a setup may render.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AlpacaMarketData } from '../src/lib/marketdata/alpaca';
import { REGIME_SYMBOLS, requireInstrument } from '../src/lib/config/instruments';
import { DEFAULT_RISK } from '../src/lib/config/risk';
import { runBacktest } from '../src/lib/backtest/harness';
import { buildApproval, renderMarkdown } from '../src/lib/backtest/report';
import { syntheticHistory } from '../src/lib/testing/synthetic';
import type { Bar } from '../src/lib/types';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

interface Args {
  symbol: string;
  days: number;
  sessions: number;
  targetR?: number;
  synthetic: boolean;
  seed: number;
  /** Path to a pre-fetched `{ SYMBOL: Bar[] }` file, for providers without a REST client here. */
  barsFile?: string;
}

function parseArgs(argv: string[]): Args {
  const get = (flag: string): string | undefined => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  return {
    symbol: (get('--symbol') ?? 'MSFT').toUpperCase(),
    days: Number(get('--days') ?? 30),
    sessions: Number(get('--sessions') ?? 40),
    targetR: get('--target-r') ? Number(get('--target-r')) : undefined,
    synthetic: argv.includes('--synthetic'),
    seed: Number(get('--seed') ?? 42),
    barsFile: get('--bars'),
  };
}

async function loadBars(args: Args): Promise<Record<string, Bar[]>> {
  if (args.barsFile) {
    const bars = JSON.parse(readFileSync(args.barsFile, 'utf8')) as Record<string, Bar[]>;
    for (const [symbol, series] of Object.entries(bars)) {
      console.log(`${symbol}: ${series.length} bars from ${args.barsFile}`);
    }
    return bars;
  }

  const key = process.env.ALPACA_KEY;
  const secret = process.env.ALPACA_SECRET;

  if (args.synthetic || !key || !secret) {
    if (!args.synthetic) {
      console.warn('ALPACA_KEY/ALPACA_SECRET not set — falling back to a synthetic tape.');
      console.warn('A synthetic run validates the plumbing, NOT the edge. Do not ship on it.\n');
    }
    return syntheticHistory({
      symbols: [args.symbol, ...REGIME_SYMBOLS],
      sessions: args.sessions,
      seed: args.seed,
    });
  }

  const source = new AlpacaMarketData({
    keyId: key,
    secretKey: secret,
    dataUrl: process.env.ALPACA_DATA_URL ?? 'https://data.alpaca.markets',
  });
  const start = Date.now() - args.days * 24 * 3600_000;
  const symbols = [...new Set([args.symbol, ...REGIME_SYMBOLS])];
  const out: Record<string, Bar[]> = {};
  for (const symbol of symbols) {
    process.stdout.write(`fetching ${symbol}… `);
    out[symbol] = await source.getBars({ symbol, start, limit: 10_000 });
    console.log(`${out[symbol]?.length ?? 0} bars`);
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const instrument = requireInstrument(args.symbol);
  const bars = await loadBars(args);

  const report = await runBacktest({
    bars,
    instrument,
    risk: DEFAULT_RISK,
    targetR: args.targetR,
  });

  const markdown = renderMarkdown(report);
  const outDir = join(root, 'backtest-reports');
  mkdirSync(outDir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  const reportPath = join(outDir, `${report.symbol}-${report.targetR}R-${stamp}.md`);
  writeFileSync(reportPath, markdown);

  const approvalPath = join(root, 'src/data/approvals.json');
  writeFileSync(approvalPath, `${JSON.stringify(buildApproval(report), null, 2)}\n`);

  console.log(markdown.split('\n').slice(0, 40).join('\n'));
  console.log(`\nreport:    ${reportPath}`);
  console.log(`approvals: ${approvalPath}`);

  const approvedCount = report.perSetup.filter((s) => s.approved).length;
  console.log(`\n${approvedCount}/${report.perSetup.length} setups cleared the gate.`);
  if (approvedCount === 0) console.log('No setup will render in the dashboard until one does.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
