import { describe, expect, it } from 'vitest';
import { emptyMemory, evaluate, noteEscalation, releaseSymbol, type RuleInput } from './engine';
import { computeFeatures } from '@/lib/signals/features';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { requireInstrument } from '@/lib/config/instruments';
import { buildDay, chop, FIXTURE_DAY, ramp } from '@/lib/testing/fixtures';
import { etTimeOnSameDay } from '@/lib/time';
import { computeRegime } from '@/lib/context/regime';
import type { DailyCounters, MarketContext, SignalEvent } from '@/lib/types';

/**
 * The synthetic fixture trades around $100, so its ATR is smaller than the live MSFT floor.
 * Tests that are not about the ATR floor use a fixture-scaled instrument.
 */
const MSFT = requireInstrument('MSFT');
const FIXTURE_INSTRUMENT = { ...MSFT, minAtr: 0.1 };
const NOON = etTimeOnSameDay(FIXTURE_DAY, 12, 0);

const bars = buildDay([...chop(100, 0.2, 15), ...ramp(100, 100.15, 8), 100.3], {
  wick: 0.03,
  volume: [...new Array(23).fill(1000), 2600],
}).bars;
const maybeFeatures = computeFeatures('MSFT', bars);
if (!maybeFeatures) throw new Error('fixture produced no features');
const features = maybeFeatures;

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

function context(overrides: Partial<MarketContext> = {}): MarketContext {
  return {
    asOf: NOON,
    regime: computeRegime({}),
    headlines: [],
    events: [],
    entriesBlocked: false,
    blockReasons: [],
    ...overrides,
  };
}

const longSignal: SignalEvent = {
  setup: 'opening_range_breakout',
  symbol: 'MSFT',
  t: NOON,
  side: 'long',
  price: 400,
  proposedStop: 399,
  nextObstacle: null,
  strength: 0.7,
  evidence: {},
};

function input(overrides: Partial<RuleInput> = {}): RuleInput {
  return {
    now: NOON,
    instrument: FIXTURE_INSTRUMENT,
    features,
    signals: [longSignal],
    context: context(),
    counters: counters(),
    risk: DEFAULT_RISK,
    memory: emptyMemory(),
    ...overrides,
  };
}

describe('rule engine', () => {
  it('escalates a clean candidate with a sized proposal attached', () => {
    const decision = evaluate(input());
    expect(decision.escalate).toBe(true);
    expect(decision.signal?.setup).toBe('opening_range_breakout');
    expect(decision.proposal?.shares).toBeGreaterThan(0);
    expect(decision.proposal?.rrRatio).toBe(3);
  });

  it('does nothing when no setup fired', () => {
    const decision = evaluate(input({ signals: [] }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections).toEqual([]);
  });

  it('never escalates outside the session', () => {
    const preMarket = evaluate(input({ now: etTimeOnSameDay(FIXTURE_DAY, 8, 30) }));
    expect(preMarket.escalate).toBe(false);
    expect(preMarket.sessionStatus).toBe('PRE_OPEN');
  });

  it('never escalates once the daily loss budget is spent', () => {
    const decision = evaluate(input({ counters: counters({ realizedLoss: 400 }) }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('daily loss budget');
  });

  it('never escalates past the max-trades cap', () => {
    const decision = evaluate(input({ counters: counters({ tradesRecommended: 3 }) }));
    expect(decision.rejections[0]).toContain('max trades');
  });

  it('respects the event guard before spending an LLM call', () => {
    const blocked = context({ entriesBlocked: true, blockReasons: ['CPI 08:30 ET in 12m — no new entries'] });
    const decision = evaluate(input({ context: blocked }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('CPI');
  });

  it('enforces one live recommendation per ticker', () => {
    const memory = { lastTriggerAt: {}, openSymbols: ['MSFT'] };
    const decision = evaluate(input({ memory }));
    expect(decision.rejections[0]).toContain('one position per ticker');
  });

  it('debounces a repeat trigger inside the cooldown', () => {
    const memory = { lastTriggerAt: { 'MSFT:opening_range_breakout': NOON - 5 * 60_000 }, openSymbols: [] };
    const decision = evaluate(input({ memory }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('cooling down');
  });

  it('allows the same setup again after the cooldown elapses', () => {
    const memory = { lastTriggerAt: { 'MSFT:opening_range_breakout': NOON - 40 * 60_000 }, openSymbols: [] };
    expect(evaluate(input({ memory })).escalate).toBe(true);
  });

  it('drops a counter-trend candidate in an opposing regime', () => {
    const riskOff = context({ regime: { ...computeRegime({}), regime: 'risk_off' } });
    const decision = evaluate(input({ context: riskOff }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('fights a risk_off tape');
  });

  it('lets an exceptional counter-trend candidate through', () => {
    const riskOff = context({ regime: { ...computeRegime({}), regime: 'risk_off' } });
    const decision = evaluate(input({ context: riskOff, signals: [{ ...longSignal, strength: 0.9 }] }));
    expect(decision.escalate).toBe(true);
  });

  it('drops a candidate whose target sits beyond resistance', () => {
    const capped = { ...longSignal, nextObstacle: 401 };
    const decision = evaluate(input({ signals: [capped] }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('beyond resistance');
  });

  it('stands down when the session lacks the range for the R target', () => {
    const dull = { ...FIXTURE_INSTRUMENT, minAtr: 5 };
    const decision = evaluate(input({ instrument: dull }));
    expect(decision.escalate).toBe(false);
    expect(decision.rejections[0]).toContain('below the 5 floor');
  });

  it('escalates the strongest of several simultaneous signals', () => {
    const weak = { ...longSignal, setup: 'vwap_reclaim' as const, strength: 0.4 };
    const strong = { ...longSignal, setup: 'ema_pullback_continuation' as const, strength: 0.9 };
    const decision = evaluate(input({ signals: [weak, strong] }));
    expect(decision.signal?.setup).toBe('ema_pullback_continuation');
  });

  it('falls through to the next candidate when the strongest is on cooldown', () => {
    const weak = { ...longSignal, setup: 'vwap_reclaim' as const, strength: 0.4 };
    const strong = { ...longSignal, setup: 'ema_pullback_continuation' as const, strength: 0.9 };
    const memory = {
      lastTriggerAt: { 'MSFT:ema_pullback_continuation': NOON - 60_000 },
      openSymbols: [],
    };
    const decision = evaluate(input({ signals: [weak, strong], memory }));
    expect(decision.signal?.setup).toBe('vwap_reclaim');
  });

  it('sizes against the remaining budget rather than the full risk_pct', () => {
    const decision = evaluate(input({ counters: counters({ realizedLoss: 315 }) }));
    expect(decision.proposal?.shares).toBe(60);
    expect(decision.proposal?.cappedBy).toBe('daily loss budget');
  });
});

describe('rule engine memory', () => {
  it('records an escalation for the cooldown and the one-per-ticker rule', () => {
    const memory = noteEscalation(emptyMemory(), longSignal, NOON);
    expect(memory.lastTriggerAt['MSFT:opening_range_breakout']).toBe(NOON);
    expect(memory.openSymbols).toEqual(['MSFT']);
  });

  it('does not double-register a symbol', () => {
    let memory = noteEscalation(emptyMemory(), longSignal, NOON);
    memory = noteEscalation(memory, longSignal, NOON + 60_000);
    expect(memory.openSymbols).toEqual(['MSFT']);
  });

  it('frees the ticker when its recommendation closes out', () => {
    const memory = releaseSymbol(noteEscalation(emptyMemory(), longSignal, NOON), 'MSFT');
    expect(memory.openSymbols).toEqual([]);
    // The cooldown survives the release — that is the point of debouncing.
    expect(memory.lastTriggerAt['MSFT:opening_range_breakout']).toBe(NOON);
  });
});
