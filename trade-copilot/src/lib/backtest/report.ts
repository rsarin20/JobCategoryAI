import type { BacktestReport, SetupStats } from './harness';

/**
 * Markdown rendering of a backtest run, plus the machine-readable approval file the dashboard reads.
 *
 * The report is written to be read by a sceptic: sample size, the news source actually used, and
 * every disqualifying note appear next to the headline numbers, so an under-powered result cannot
 * be mistaken for a validated one.
 */

export function renderMarkdown(report: BacktestReport): string {
  const lines: string[] = [];
  const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

  lines.push(`# Backtest — ${report.symbol} (${report.instrumentType})`);
  lines.push('');
  lines.push(`- Period: ${date(report.from)} → ${date(report.to)} (${report.sessions} sessions)`);
  lines.push(`- R target: ${report.targetR}:1`);
  lines.push(`- Reasoning client: \`${report.llmModel}\``);
  lines.push(`- News source: \`${report.newsSource}\``);
  lines.push(
    `- Risk: ${(report.riskConfig.riskPct * 100).toFixed(2)}% of $${report.riskConfig.equity.toLocaleString()} per trade, ` +
      `max ${report.riskConfig.maxTradesPerDay} trades/day, $${report.riskConfig.dailyMaxLoss} daily stop, ` +
      `$${report.riskConfig.costPerShare.toFixed(2)}/share costs`,
  );
  lines.push('');

  if (report.newsSource === 'none') {
    lines.push(
      '> **Caveat:** no historical news snapshot was supplied, so the news layer contributed nothing to these results. ' +
        'Regime and the event guard still applied. Treat headline-sensitive setups as untested.',
    );
    lines.push('');
  }
  if (report.llmModel.startsWith('stub:')) {
    lines.push(
      '> **Caveat:** replay used the deterministic accept-all reasoning stub, so this measures the signal + rule + ' +
        'risk engine. Live Claude can only decline candidates, so the live system should trade no more than this.',
    );
    lines.push('');
  }

  lines.push('## Per setup');
  lines.push('');
  lines.push(
    '| Setup | Trades | Target hit | Win rate | Avg R | Total R | Max DD (R) | Scale-out reached | Total R (no scale-out) | Approved |',
  );
  lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---:|:--:|');
  for (const stats of [...report.perSetup, report.overall]) lines.push(row(stats));
  lines.push('');

  lines.push('## Gate');
  lines.push('');
  for (const stats of report.perSetup) {
    const mark = stats.approved ? '✅' : '⛔';
    lines.push(`- ${mark} **${stats.setup}** — ${stats.approvalNotes.join('; ') || 'no notes'}`);
  }
  lines.push('');
  lines.push(
    `A setup renders in the live dashboard only while it is ✅ here. At ${report.targetR}:1 the pre-cost break-even ` +
      `hit rate is about ${(100 / (report.targetR + 1)).toFixed(0)}%, so a low win rate with positive expectancy is the ` +
      'expected shape of a working system, not a warning sign.',
  );
  lines.push('');

  lines.push('## Scale-out effect');
  lines.push('');
  const withPlan = report.overall.totalR;
  const withoutPlan = report.overall.totalRNoScaleOut;
  lines.push(`- With the 50% @ 1.5R plan: **${withPlan}R** total`);
  lines.push(`- All-or-nothing at ${report.targetR}R: **${withoutPlan}R** total`);
  lines.push(
    withPlan >= withoutPlan
      ? '- The scale-out plan improved (or matched) realized R on this sample.'
      : '- The scale-out plan cost realized R on this sample: the runners paid more than the partials protected.',
  );
  lines.push('');

  if (report.trades.length > 0) {
    lines.push('## Trades');
    lines.push('');
    lines.push('| Date | Setup | Side | Entry | Stop | Target | Outcome | R | MAE (R) | Regime |');
    lines.push('|---|---|---|---:|---:|---:|---|---:|---:|---|');
    for (const trade of report.trades) {
      lines.push(
        `| ${trade.sessionDate} | ${trade.setup} | ${trade.side} | ${trade.entry} | ${trade.stop} | ${trade.target} | ${trade.outcome} | ${trade.rMultiple} | ${trade.maeR} | ${trade.regime} |`,
      );
    }
    lines.push('');
  }

  lines.push('---');
  lines.push('');
  lines.push(
    '_Outputs are hypotheses, not validated alpha. Paper-trade first and measure the realized 3R hit rate against ' +
      'this report before risking money._',
  );
  lines.push('');
  return lines.join('\n');
}

function row(stats: SetupStats): string {
  return `| ${stats.setup} | ${stats.trades} | ${pct(stats.targetHitRate)} | ${pct(stats.winRate)} | ${stats.avgR} | ${stats.totalR} | ${stats.maxDrawdownR} | ${pct(stats.scaleOutReachedRate)} | ${stats.totalRNoScaleOut} | ${stats.approved ? '✅' : '⛔'} |`;
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

/** The file the dashboard reads to decide which setups may render. */
export interface ApprovalFile {
  generatedAt: string;
  symbol: string;
  targetR: number;
  sessions: number;
  approved: Record<string, boolean>;
  stats: Record<string, { trades: number; expectancyR: number; targetHitRate: number }>;
}

export function buildApproval(report: BacktestReport): ApprovalFile {
  const approved: ApprovalFile['approved'] = {};
  const stats: ApprovalFile['stats'] = {};
  for (const setup of report.perSetup) {
    approved[setup.setup] = setup.approved;
    stats[setup.setup] = {
      trades: setup.trades,
      expectancyR: setup.expectancyR,
      targetHitRate: setup.targetHitRate,
    };
  }
  return {
    generatedAt: new Date().toISOString(),
    symbol: report.symbol,
    targetR: report.targetR,
    sessions: report.sessions,
    approved,
    stats,
  };
}
