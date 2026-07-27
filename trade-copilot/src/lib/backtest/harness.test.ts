import { describe, expect, it } from 'vitest';
import { MIN_SAMPLE, runBacktest, summarize, type BacktestTrade } from './harness';
import { buildApproval, renderMarkdown } from './report';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { requireInstrument } from '@/lib/config/instruments';
import { syntheticHistory } from '@/lib/testing/synthetic';
import type { Instrument } from '@/lib/types';

const MSFT: Instrument = { ...requireInstrument('MSFT'), minAtr: 0.05 };

/** Small deterministic tape — enough sessions to exercise the loop, not enough to be slow. */
const bars = syntheticHistory({ symbols: ['MSFT', 'SPY', 'QQQ', 'XLK'], sessions: 6, seed: 7 });

function trade(overrides: Partial<BacktestTrade> = {}): BacktestTrade {
  return {
    id: 't',
    sessionDate: '2024-01-02',
    setup: 'opening_range_breakout',
    side: 'long',
    triggeredAt: 0,
    entry: 100,
    stop: 99,
    target: 103,
    targetR: 3,
    shares: 100,
    outcome: 'target',
    rMultiple: 2.25,
    rMultipleNoScaleOut: 3,
    scaledOut: true,
    maeR: 0.4,
    mfeR: 3,
    barsHeld: 12,
    regime: 'risk_on',
    ...overrides,
  };
}

describe('runBacktest', () => {
  it('replays without throwing and reports the run parameters', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: DEFAULT_RISK });
    expect(report.symbol).toBe('MSFT');
    expect(report.sessions).toBeGreaterThan(0);
    expect(report.targetR).toBe(3);
    expect(report.llmModel).toContain('stub:');
    expect(report.perSetup).toHaveLength(3);
  });

  it('honours an R-target override, so 2R vs 3R can be compared', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: DEFAULT_RISK, targetR: 2 });
    expect(report.targetR).toBe(2);
    for (const t of report.trades) {
      const risk = Math.abs(t.entry - t.stop);
      expect(Math.abs(t.target - t.entry) / risk).toBeCloseTo(2, 1);
    }
  });

  it('applies the live max-trades-per-day cap during replay', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: { ...DEFAULT_RISK, maxTradesPerDay: 1 } });
    const perDay = new Map<string, number>();
    for (const t of report.trades) perDay.set(t.sessionDate, (perDay.get(t.sessionDate) ?? 0) + 1);
    for (const count of perDay.values()) expect(count).toBeLessThanOrEqual(1);
  });

  it('never produces a trade whose reward-to-risk is below the target', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: DEFAULT_RISK });
    for (const t of report.trades) {
      const risk = Math.abs(t.entry - t.stop);
      expect(Math.abs(t.target - t.entry) / risk).toBeGreaterThanOrEqual(2.99);
    }
  });

  it('refuses to run without bars for the traded symbol', async () => {
    await expect(runBacktest({ bars: { SPY: bars.SPY ?? [] }, instrument: MSFT, risk: DEFAULT_RISK })).rejects.toThrow(
      /no bars supplied/,
    );
  });
});

describe('summarize', () => {
  it('reports nothing approved on an empty sample', () => {
    const stats = summarize('vwap_reclaim', [], 3);
    expect(stats.approved).toBe(false);
    expect(stats.approvalNotes[0]).toContain('no trades');
  });

  it('refuses approval below the minimum sample even with a great average', () => {
    const stats = summarize('vwap_reclaim', [trade(), trade(), trade()], 3);
    expect(stats.avgR).toBeGreaterThan(0);
    expect(stats.approved).toBe(false);
    expect(stats.approvalNotes.join(' ')).toContain('below the');
  });

  it('refuses approval on a big sample with negative expectancy', () => {
    const losers = new Array(MIN_SAMPLE + 5).fill(null).map(() => trade({ outcome: 'stop', rMultiple: -1 }));
    const stats = summarize('vwap_reclaim', losers, 3);
    expect(stats.approved).toBe(false);
    expect(stats.approvalNotes.join(' ')).toContain('not positive');
  });

  it('approves a large sample with positive expectancy', () => {
    const winners = new Array(MIN_SAMPLE + 5).fill(null).map(() => trade());
    const stats = summarize('vwap_reclaim', winners, 3);
    expect(stats.approved).toBe(true);
    expect(stats.targetHitRate).toBe(1);
  });

  it('measures drawdown against the running R peak', () => {
    const stats = summarize(
      'ALL',
      [trade({ rMultiple: 2 }), trade({ rMultiple: -1 }), trade({ rMultiple: -1 }), trade({ rMultiple: 1 })],
      3,
    );
    expect(stats.totalR).toBe(1);
    expect(stats.maxDrawdownR).toBe(2);
  });

  it('separates the scale-out result from the all-or-nothing result', () => {
    const stats = summarize('ALL', [trade(), trade()], 3);
    expect(stats.totalR).toBeCloseTo(4.5, 3);
    expect(stats.totalRNoScaleOut).toBeCloseTo(6, 3);
  });

  it('counts a low win rate with positive expectancy as approvable', () => {
    // The 1:3 shape: 1 win in 4, and still profitable.
    const sample = new Array(MIN_SAMPLE + 4).fill(null).map((_, i) =>
      i % 4 === 0 ? trade({ rMultiple: 3 }) : trade({ outcome: 'stop', rMultiple: -0.6 }),
    );
    const stats = summarize('opening_range_breakout', sample, 3);
    expect(stats.winRate).toBeLessThan(0.4);
    expect(stats.approved).toBe(true);
  });
});

describe('report rendering', () => {
  it('states the caveats when the run used no news and a stub client', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: DEFAULT_RISK });
    const markdown = renderMarkdown(report);
    expect(markdown).toContain('no historical news snapshot');
    expect(markdown).toContain('accept-all reasoning stub');
    expect(markdown).toContain('Paper-trade first');
  });

  it('builds an approval file the dashboard gate can read', async () => {
    const report = await runBacktest({ bars, instrument: MSFT, risk: DEFAULT_RISK });
    const approval = buildApproval(report);
    expect(Object.keys(approval.approved)).toContain('opening_range_breakout');
    expect(approval.symbol).toBe('MSFT');
    // A six-session synthetic random walk must never clear the gate.
    expect(Object.values(approval.approved).every((v) => v === false)).toBe(true);
  });
});
