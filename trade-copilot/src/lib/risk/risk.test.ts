import { describe, expect, it } from 'vitest';
import {
  buildProposal,
  positionSize,
  priceAtR,
  rrRatio,
  scaleOutExpectancy,
  targetFor,
} from './sizing';
import { budgetRemaining, describeScaleOut, enforceRisk, sessionGate } from './limits';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { requireInstrument } from '@/lib/config/instruments';
import { etTimeOnSameDay } from '@/lib/time';
import type { DailyCounters, SignalEvent, TradeTicket } from '@/lib/types';
import { FIXTURE_DAY } from '@/lib/testing/fixtures';

const MSFT = requireInstrument('MSFT');
const SPY = requireInstrument('SPY');

function counters(overrides: Partial<DailyCounters> = {}): DailyCounters {
  return {
    sessionDate: '2024-03-05',
    tradesRecommended: 0,
    realizedR: 0,
    realizedLoss: 0,
    llmCalls: 0,
    blockedReason: null,
    ...overrides,
  };
}

const signal: SignalEvent = {
  setup: 'opening_range_breakout',
  symbol: 'MSFT',
  t: FIXTURE_DAY,
  side: 'long',
  price: 400,
  proposedStop: 399,
  nextObstacle: null,
  strength: 0.7,
  evidence: {},
};

function ticketFrom(overrides: Partial<TradeTicket> = {}): TradeTicket {
  return {
    ticker: 'MSFT',
    action: 'BUY',
    entry: 400,
    stop: 399,
    target: 403,
    scale_out: [{ at_R: 1.5, pct: 50 }],
    rr_ratio: 3,
    size_shares: 125,
    confidence: 0.7,
    rationale: 'why',
    news_basis: 'none',
    regime: 'risk_on',
    invalidation: 'loses VWAP',
    time_in_force: 'DAY',
    ...overrides,
  };
}

describe('positionSize', () => {
  it('risks exactly risk_pct of equity at the 1R stop', () => {
    const size = positionSize(400, 399, { equity: 25_000, riskPct: 0.005 });
    expect(size.shares).toBe(125); // $125 / $1
    expect(size.dollarRisk).toBe(125);
  });

  it('halves the size when the stop is twice as wide — the dollar loss is unchanged', () => {
    const tight = positionSize(400, 399, { equity: 25_000, riskPct: 0.005 });
    const wide = positionSize(400, 398, { equity: 25_000, riskPct: 0.005 });
    expect(wide.shares).toBe(Math.floor(tight.shares / 2));
    // Share counts are whole numbers, so the two risks match to within one share of slippage.
    expect(Math.abs(wide.dollarRisk - tight.dollarRisk)).toBeLessThanOrEqual(2);
  });

  it('trims to the remaining daily budget', () => {
    const size = positionSize(400, 399, { equity: 25_000, riskPct: 0.005, budgetRemaining: 60 });
    expect(size.shares).toBe(60);
    expect(size.cappedBy).toBe('daily loss budget');
  });

  it('caps notional at the configured multiple of equity', () => {
    const size = positionSize(400, 399.99, { equity: 25_000, riskPct: 0.5, maxNotionalMultiple: 1 });
    expect(size.shares).toBe(Math.floor(25_000 / 400));
    expect(size.cappedBy).toBe('notional cap');
  });

  it('does not cap a normally sized trade', () => {
    expect(positionSize(400, 399, { equity: 25_000, riskPct: 0.005 }).cappedBy).toBeNull();
  });

  it('returns zero shares for a zero-width stop instead of dividing by zero', () => {
    expect(positionSize(400, 400, { equity: 25_000, riskPct: 0.005 }).shares).toBe(0);
  });
});

describe('targets and R multiples', () => {
  it('places a 3R long target three risk units above entry', () => {
    expect(targetFor(400, 399, 'long', 3)).toBe(403);
  });

  it('places a 3R short target three risk units below entry', () => {
    expect(targetFor(400, 401, 'short', 3)).toBe(397);
  });

  it('computes rr from the actual prices', () => {
    expect(rrRatio(400, 399, 403, 'long')).toBe(3);
    expect(rrRatio(400, 399, 401.5, 'long')).toBe(1.5);
    expect(rrRatio(400, 401, 397, 'short')).toBe(3);
  });

  it('prices the scale-out leg at 1.5R', () => {
    expect(priceAtR(400, 399, 'long', 1.5)).toBe(401.5);
  });
});

describe('buildProposal', () => {
  it('produces a complete, sized 3R ticket for a single stock', () => {
    const proposal = buildProposal(signal, MSFT, DEFAULT_RISK);
    expect(proposal.target).toBe(403);
    expect(proposal.rrRatio).toBe(3);
    expect(proposal.shares).toBe(125);
    expect(proposal.dollarRisk).toBe(125);
    expect(proposal.dollarReward).toBe(375);
    expect(proposal.rejection).toBeNull();
  });

  it('uses the index ETF R target rather than forcing 3R', () => {
    const spySignal = { ...signal, symbol: 'SPY', price: 500, proposedStop: 499.5 };
    const proposal = buildProposal(spySignal, SPY, DEFAULT_RISK);
    expect(proposal.targetR).toBe(2);
    expect(proposal.target).toBe(501);
  });

  it('refuses a target that sits beyond real resistance', () => {
    const capped = { ...signal, nextObstacle: 401 };
    expect(buildProposal(capped, MSFT, DEFAULT_RISK).rejection).toContain('beyond resistance');
  });

  it('accepts a target that reaches before resistance', () => {
    const roomy = { ...signal, nextObstacle: 405 };
    expect(buildProposal(roomy, MSFT, DEFAULT_RISK).rejection).toBeNull();
  });

  it('refuses when the daily budget cannot fund a single share', () => {
    const proposal = buildProposal(signal, MSFT, DEFAULT_RISK, { budgetRemaining: 0.5 });
    expect(proposal.rejection).toContain('fewer than 1 share');
  });
});

describe('sessionGate', () => {
  const at = (h: number, m: number) => etTimeOnSameDay(FIXTURE_DAY, h, m);

  it('is active during regular hours with a clean slate', () => {
    const gate = sessionGate(at(10, 30), counters(), DEFAULT_RISK);
    expect(gate.allowed).toBe(true);
    expect(gate.status).toBe('ACTIVE');
  });

  it('is pre-open before 09:30 ET', () => {
    expect(sessionGate(at(9, 0), counters(), DEFAULT_RISK).status).toBe('PRE_OPEN');
  });

  it('is closed after 16:00 ET', () => {
    expect(sessionGate(at(16, 5), counters(), DEFAULT_RISK).status).toBe('CLOSED');
  });

  it('is closed at the weekend', () => {
    const saturday = FIXTURE_DAY + 4 * 24 * 3600_000;
    expect(sessionGate(etTimeOnSameDay(saturday, 11, 0), counters(), DEFAULT_RISK).status).toBe('CLOSED');
  });

  it('blocks once the daily loss budget is spent', () => {
    const gate = sessionGate(at(11, 0), counters({ realizedLoss: DEFAULT_RISK.dailyMaxLoss }), DEFAULT_RISK);
    expect(gate.allowed).toBe(false);
    expect(gate.status).toBe('BLOCKED');
    expect(gate.reasons[0]).toContain('daily loss budget');
  });

  it('blocks once max trades is reached', () => {
    const gate = sessionGate(at(11, 0), counters({ tradesRecommended: DEFAULT_RISK.maxTradesPerDay }), DEFAULT_RISK);
    expect(gate.reasons[0]).toContain('max trades');
  });

  it('blocks once the LLM call ceiling is reached', () => {
    const gate = sessionGate(at(11, 0), counters({ llmCalls: DEFAULT_RISK.maxLlmCallsPerDay }), DEFAULT_RISK);
    expect(gate.reasons[0]).toContain('LLM call ceiling');
  });

  it('blocks new setups after the cutoff', () => {
    expect(sessionGate(at(15, 30), counters(), DEFAULT_RISK).allowed).toBe(false);
  });

  it('winds down near the close', () => {
    const risk = { ...DEFAULT_RISK, noNewSetupsAfterMin: 15 * 60 + 50 };
    expect(sessionGate(at(15, 35), counters(), risk).status).toBe('WINDING_DOWN');
  });

  it('reports the remaining budget', () => {
    expect(budgetRemaining(counters({ realizedLoss: 100 }), DEFAULT_RISK)).toBe(275);
    expect(budgetRemaining(counters({ realizedLoss: 9999 }), DEFAULT_RISK)).toBe(0);
  });
});

describe('enforceRisk', () => {
  const proposal = buildProposal(signal, MSFT, DEFAULT_RISK);

  it('passes a compliant ticket through untouched', () => {
    const result = enforceRisk(ticketFrom(), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.rejection).toBeNull();
    expect(result.adjustments).toEqual([]);
    expect(result.ticket.size_shares).toBe(125);
  });

  it('overrides a size the LLM invented', () => {
    const result = enforceRisk(ticketFrom({ size_shares: 5000 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.size_shares).toBe(125);
    expect(result.adjustments.some((a) => a.field === 'size_shares')).toBe(true);
  });

  it('refuses to let the LLM widen the stop', () => {
    const result = enforceRisk(ticketFrom({ stop: 396 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.stop).toBe(399);
    expect(result.adjustments.find((a) => a.field === 'stop')?.reason).toContain('widened');
  });

  it('refuses to let the LLM tighten the stop into the noise', () => {
    const result = enforceRisk(ticketFrom({ stop: 399.9 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.stop).toBe(399);
    expect(result.adjustments.find((a) => a.field === 'stop')?.reason).toContain('tightened');
  });

  it('rejects a sub-3R ticket rather than shipping it', () => {
    // Target only 1.5R away and a stop the code will restore -> the rr floor rewrites the target.
    const result = enforceRisk(ticketFrom({ target: 401.5, rr_ratio: 1.5 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.target).toBe(403);
    expect(result.ticket.rr_ratio).toBe(3);
    expect(result.adjustments.some((a) => a.field === 'target')).toBe(true);
  });

  it('stands aside when the LLM flips the direction of the signal', () => {
    const result = enforceRisk(ticketFrom({ action: 'SELL' }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.action).toBe('STAND_ASIDE');
    expect(result.rejection).toContain('against a long signal');
  });

  it('leaves an explicit STAND_ASIDE alone', () => {
    const result = enforceRisk(ticketFrom({ action: 'STAND_ASIDE' }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.rejection).toBeNull();
    expect(result.ticket.size_shares).toBe(0);
  });

  it('trims size to the remaining daily budget', () => {
    const result = enforceRisk(ticketFrom(), proposal, MSFT, DEFAULT_RISK, counters({ realizedLoss: 315 }));
    expect(result.ticket.size_shares).toBe(60);
    expect(result.dollarRisk).toBe(60);
  });

  it('stands aside when the budget cannot fund a share', () => {
    const result = enforceRisk(ticketFrom(), proposal, MSFT, DEFAULT_RISK, counters({ realizedLoss: 374.8 }));
    expect(result.ticket.action).toBe('STAND_ASIDE');
    expect(result.rejection).toContain('zero shares');
  });

  it('restores a missing scale-out plan', () => {
    const result = enforceRisk(ticketFrom({ scale_out: [] }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.scale_out).toEqual([{ at_R: 1.5, pct: 50 }]);
  });

  it('rejects a scale-out at or beyond the target', () => {
    const result = enforceRisk(
      ticketFrom({ scale_out: [{ at_R: 3, pct: 50 }] }),
      proposal,
      MSFT,
      DEFAULT_RISK,
      counters(),
    );
    expect(result.ticket.scale_out).toEqual([{ at_R: 1.5, pct: 50 }]);
  });

  it('snaps an entry that drifted away from the trigger price', () => {
    const result = enforceRisk(ticketFrom({ entry: 402 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.entry).toBe(400);
  });

  it('clamps confidence into 0..1', () => {
    const result = enforceRisk(ticketFrom({ confidence: 4 }), proposal, MSFT, DEFAULT_RISK, counters());
    expect(result.ticket.confidence).toBe(1);
  });

  it('always forces DAY time in force', () => {
    const overnight = { ...ticketFrom(), time_in_force: 'GTC' } as unknown as TradeTicket;
    expect(enforceRisk(overnight, proposal, MSFT, DEFAULT_RISK, counters()).ticket.time_in_force).toBe('DAY');
  });
});

describe('describeScaleOut', () => {
  it('spells out the partial, the breakeven move and the runner', () => {
    const text = describeScaleOut(ticketFrom(), 'long', 3);
    expect(text).toContain('50% @ 1.5R (401.50)');
    expect(text).toContain('breakeven');
    expect(text).toContain('runner to 3R (403.00)');
  });
});

describe('scaleOutExpectancy', () => {
  it('is negative at a hit rate below the 1:3 breakeven', () => {
    expect(scaleOutExpectancy(0.1, 0.3)).toBeLessThan(0);
  });

  it('is positive at a healthy 3R hit rate', () => {
    expect(scaleOutExpectancy(0.3, 0.55)).toBeGreaterThan(0);
  });

  it('never credits the target more often than the scale-out', () => {
    expect(scaleOutExpectancy(0.9, 0.4)).toBe(scaleOutExpectancy(0.4, 0.4));
  });
});
