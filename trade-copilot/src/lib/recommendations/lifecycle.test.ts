import { describe, expect, it } from 'vitest';
import { freshnessSeconds, isTerminal, updateRecommendation } from './lifecycle';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { sessionOpen } from '@/lib/testing/fixtures';
import type { Bar, Recommendation } from '@/lib/types';

const OPEN = sessionOpen();
const CREATED = OPEN + 30 * 60_000;
const FLATTEN = OPEN + 385 * 60_000;

function bar(minute: number, low: number, high: number, close = (low + high) / 2): Bar {
  return { t: OPEN + minute * 60_000, o: close, h: high, l: low, c: close, v: 1000 };
}

function recommendation(overrides: Partial<Recommendation> = {}): Recommendation {
  return {
    id: 'MSFT-orb-1',
    createdAt: CREATED,
    sessionDate: '2024-03-05',
    symbol: 'MSFT',
    setup: 'opening_range_breakout',
    ticket: {
      ticker: 'MSFT',
      action: 'BUY',
      entry: 100,
      stop: 99,
      target: 103,
      scale_out: [{ at_R: 1.5, pct: 50 }],
      rr_ratio: 3,
      size_shares: 125,
      confidence: 0.7,
      rationale: 'why',
      news_basis: 'none',
      regime: 'risk_on',
      invalidation: 'loses VWAP',
      time_in_force: 'DAY',
    },
    validity: 'ENTRY_IN_RANGE',
    userState: 'NEW',
    expiresAt: CREATED + 10 * 60_000,
    signals: [],
    regime: 'risk_on',
    headlineIds: [],
    eventLabels: [],
    adjustments: [],
    dollarRisk: 125,
    dollarReward: 375,
    chart: [],
    ...overrides,
  };
}

describe('updateRecommendation', () => {
  it('stays in range while price hugs the entry', () => {
    const bars = [bar(30, 99.9, 100.1, 100.05)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('ENTRY_IN_RANGE');
    expect(update.closed).toBe(false);
  });

  it('marks the entry missed once price runs away', () => {
    const bars = [bar(30, 100, 100.6, 100.6)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('MISSED');
  });

  it('expires an untriggered ticket after its TTL', () => {
    const bars = [bar(30, 99.9, 100.1, 100.0)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 11 * 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('EXPIRED');
    expect(update.closed).toBe(true);
  });

  it('invalidates and books the loss when the stop is taken out', () => {
    const bars = [bar(30, 98.8, 100.2, 98.9)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 2 * 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('INVALIDATED');
    expect(update.recommendation.outcome).toBe('stop');
    expect(update.recommendation.realizedR).toBeLessThan(0);
    expect(update.lossDelta).toBeGreaterThan(0);
    expect(update.rDelta).toBeLessThan(0);
  });

  it('does not treat reaching the target as an invalidation', () => {
    const bars = [bar(30, 100, 101.6), bar(31, 101.4, 103.5)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 3 * 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('EXPIRED');
    expect(update.recommendation.outcome).toBe('target');
    expect(update.recommendation.realizedR).toBeGreaterThan(0);
    expect(update.lossDelta).toBe(0);
  });

  it('books no loss on a breakeven scratch', () => {
    const bars = [bar(30, 100, 101.6), bar(31, 99.9, 101.0)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 3 * 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.outcome).toBe('breakeven');
    expect(update.lossDelta).toBe(0);
    expect(update.rDelta).toBeGreaterThan(0);
  });

  it('leaves a dismissed recommendation alone', () => {
    const dismissed = recommendation({ userState: 'DISMISSED' });
    const update = updateRecommendation(dismissed, [bar(30, 98, 99)], CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.validity).toBe('ENTRY_IN_RANGE');
    expect(update.closed).toBe(false);
  });

  it('does not re-book an already terminal recommendation', () => {
    const closed = recommendation({ validity: 'INVALIDATED', realizedR: -1 });
    const update = updateRecommendation(closed, [bar(30, 98, 99)], CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.closed).toBe(false);
    expect(update.lossDelta).toBe(0);
  });

  it('ignores bars from before the ticket was issued', () => {
    // A stop-width bar BEFORE issue must not close the trade.
    const bars = [bar(10, 98, 99), bar(30, 99.9, 100.1, 100)];
    const update = updateRecommendation(recommendation(), bars, CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.closed).toBe(false);
  });

  it('handles a short ticket symmetrically', () => {
    const short = recommendation({
      ticket: { ...recommendation().ticket, action: 'SELL', entry: 100, stop: 101, target: 97 },
    });
    const bars = [bar(30, 99.8, 101.2, 101.1)];
    const update = updateRecommendation(short, bars, CREATED + 60_000, DEFAULT_RISK, FLATTEN);
    expect(update.recommendation.outcome).toBe('stop');
    expect(update.lossDelta).toBeGreaterThan(0);
  });
});

describe('isTerminal / freshnessSeconds', () => {
  it('classifies terminal states', () => {
    expect(isTerminal('EXPIRED')).toBe(true);
    expect(isTerminal('INVALIDATED')).toBe(true);
    expect(isTerminal('MISSED')).toBe(true);
    expect(isTerminal('ENTRY_IN_RANGE')).toBe(false);
    expect(isTerminal('PENDING')).toBe(false);
  });

  it('counts down and never goes negative', () => {
    const rec = recommendation();
    expect(freshnessSeconds(rec, CREATED)).toBe(600);
    expect(freshnessSeconds(rec, CREATED + 20 * 60_000)).toBe(0);
  });
});
