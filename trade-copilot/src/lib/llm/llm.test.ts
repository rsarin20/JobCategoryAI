import { describe, expect, it } from 'vitest';
import { parseTicket, standAsideTicket, tradeTicketSchema } from './schema';
import { repairPrompt, systemPrompt, userPrompt } from './prompt';
import { AlwaysAcceptClient } from './client';
import { DEFAULT_RISK } from '@/lib/config/risk';
import { requireInstrument } from '@/lib/config/instruments';
import { buildProposal } from '@/lib/risk/sizing';
import { computeFeatures } from '@/lib/signals/features';
import { computeRegime } from '@/lib/context/regime';
import { buildDay, chop, FIXTURE_DAY, ramp } from '@/lib/testing/fixtures';
import { etTimeOnSameDay } from '@/lib/time';
import type { MarketContext, SignalEvent } from '@/lib/types';

const MSFT = requireInstrument('MSFT');
const SPY = requireInstrument('SPY');
const NOON = etTimeOnSameDay(FIXTURE_DAY, 12, 0);

const VALID = {
  ticker: 'MSFT',
  action: 'BUY',
  entry: 400,
  stop: 399,
  target: 403,
  scale_out: [{ at_R: 1.5, pct: 50 }],
  rr_ratio: 3,
  size_shares: 125,
  confidence: 0.68,
  rationale: 'Breakout held above VWAP on 2.6x relative volume with the tech complex leading.',
  news_basis: 'none',
  regime: 'risk_on',
  invalidation: 'A close back inside the opening range.',
  time_in_force: 'DAY',
};

describe('parseTicket', () => {
  it('accepts a bare JSON object', () => {
    const result = parseTicket(JSON.stringify(VALID));
    expect(result.ok).toBe(true);
    expect(result.ticket?.action).toBe('BUY');
  });

  it('accepts a fenced JSON block', () => {
    expect(parseTicket('```json\n' + JSON.stringify(VALID) + '\n```').ok).toBe(true);
  });

  it('accepts JSON preceded by prose', () => {
    expect(parseTicket(`Here is the ticket:\n${JSON.stringify(VALID)}`).ok).toBe(true);
  });

  it('handles braces inside string values', () => {
    const chatty = { ...VALID, rationale: 'Range {99.8, 100.2} broke on volume. Momentum intact.' };
    const result = parseTicket(JSON.stringify(chatty));
    expect(result.ok).toBe(true);
    expect(result.ticket?.rationale).toContain('{99.8');
  });

  it('rejects a response with no JSON at all', () => {
    const result = parseTicket('I would stand aside here.');
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('no JSON');
  });

  it('rejects malformed JSON with a readable error', () => {
    const result = parseTicket('{ "ticker": "MSFT", ');
    expect(result.ok).toBe(false);
    expect(result.errors[0]).toContain('invalid JSON');
  });

  it('rejects an unknown action', () => {
    const result = parseTicket(JSON.stringify({ ...VALID, action: 'HOLD' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('action');
  });

  it('rejects a non-DAY time in force', () => {
    const result = parseTicket(JSON.stringify({ ...VALID, time_in_force: 'GTC' }));
    expect(result.ok).toBe(false);
    expect(result.errors.join(' ')).toContain('time_in_force');
  });

  it('rejects a fractional share count', () => {
    expect(parseTicket(JSON.stringify({ ...VALID, size_shares: 12.5 })).ok).toBe(false);
  });

  it('rejects confidence outside 0..1', () => {
    expect(parseTicket(JSON.stringify({ ...VALID, confidence: 1.4 })).ok).toBe(false);
  });

  it('rejects a missing news_basis instead of defaulting it', () => {
    const { news_basis: _omitted, ...withoutNews } = VALID;
    expect(parseTicket(JSON.stringify(withoutNews)).ok).toBe(false);
  });

  it('reports every violated field, not just the first', () => {
    const result = parseTicket(JSON.stringify({ ...VALID, action: 'HOLD', confidence: 9 }));
    expect(result.errors.length).toBeGreaterThan(1);
  });
});

describe('standAsideTicket', () => {
  it('is schema-valid and zeroed out', () => {
    const ticket = standAsideTicket('MSFT', 'risk_off', 'event window open');
    expect(tradeTicketSchema.safeParse(ticket).success).toBe(true);
    expect(ticket.size_shares).toBe(0);
    expect(ticket.rr_ratio).toBe(0);
  });
});

const bars = buildDay([...chop(100, 0.2, 15), ...ramp(100, 100.15, 8), 100.3], {
  wick: 0.03,
  volume: [...new Array(23).fill(1000), 2600],
}).bars;
const maybeFeatures = computeFeatures('MSFT', bars);
if (!maybeFeatures) throw new Error('fixture produced no features');
const features = maybeFeatures;

const signal: SignalEvent = {
  setup: 'opening_range_breakout',
  symbol: 'MSFT',
  t: NOON,
  side: 'long',
  price: 400,
  proposedStop: 399,
  nextObstacle: null,
  strength: 0.72,
  evidence: { rel_volume: 2.6 },
};

const context: MarketContext = {
  asOf: NOON,
  regime: { ...computeRegime({}), regime: 'risk_on' },
  headlines: [
    {
      id: 'h1',
      symbols: ['MSFT'],
      t: NOON - 8 * 60_000,
      source: 'Reuters',
      title: 'Microsoft lifts Azure capacity guidance',
      url: 'https://example.com/1',
    },
  ],
  events: [],
  entriesBlocked: false,
  blockReasons: [],
};

describe('systemPrompt', () => {
  const prompt = systemPrompt(DEFAULT_RISK);

  it('states that the system never places trades', () => {
    expect(prompt).toContain('RECOMMENDATION-ONLY');
    expect(prompt).toContain('never place');
  });

  it('forbids moving the stop to manufacture a ratio', () => {
    expect(prompt).toContain('NEVER tighten or widen the stop');
  });

  it('requires DAY only', () => {
    expect(prompt).toContain('DAY ONLY');
  });

  it('makes STAND_ASIDE an explicitly good answer', () => {
    expect(prompt).toContain('STAND ASIDE IS A GOOD ANSWER');
  });

  it('requires the news basis to be cited', () => {
    expect(prompt).toContain('CITE YOUR NEWS');
  });
});

describe('userPrompt', () => {
  const proposal = buildProposal(signal, MSFT, DEFAULT_RISK);
  const prompt = userPrompt({ instrument: MSFT, signal, proposal, context, features, risk: DEFAULT_RISK, now: NOON });

  it('carries the proposed ticket the code computed', () => {
    expect(prompt).toContain('"proposed_ticket"');
    expect(prompt).toContain('"stop": 399');
    expect(prompt).toContain('"size_shares": 125');
  });

  it('carries the headline the model must cite', () => {
    expect(prompt).toContain('Microsoft lifts Azure capacity guidance');
  });

  it('tells a single stock that company news matters', () => {
    expect(prompt).toContain('Single stock');
  });

  it('tells an index ETF that company news does not', () => {
    const spySignal = { ...signal, symbol: 'SPY' };
    const spyPrompt = userPrompt({
      instrument: SPY,
      signal: spySignal,
      proposal: buildProposal(spySignal, SPY, DEFAULT_RISK),
      context,
      features,
      risk: DEFAULT_RISK,
      now: NOON,
    });
    expect(spyPrompt).toContain('company-level news is irrelevant');
    expect(spyPrompt).toContain('"required_rr": 2');
  });

  it('is valid JSON payload the model can rely on', () => {
    const payload = prompt.slice(prompt.indexOf('{'));
    expect(() => JSON.parse(payload)).not.toThrow();
  });
});

describe('repairPrompt', () => {
  it('feeds the validation errors back without inviting a changed verdict', () => {
    const prompt = repairPrompt(['action: invalid enum value']);
    expect(prompt).toContain('action: invalid enum value');
    expect(prompt).toContain('Do not change your decision to fit the schema');
  });
});

describe('AlwaysAcceptClient', () => {
  it('returns a schema-valid ticket matching the code proposal', async () => {
    const proposal = buildProposal(signal, MSFT, DEFAULT_RISK);
    const result = await new AlwaysAcceptClient().reason({
      instrument: MSFT,
      signal,
      proposal,
      context,
      features,
      risk: DEFAULT_RISK,
      now: NOON,
    });
    expect(tradeTicketSchema.safeParse(result.ticket).success).toBe(true);
    expect(result.ticket.stop).toBe(proposal.stop);
    expect(result.ticket.size_shares).toBe(proposal.shares);
  });

  it('mirrors the signal direction on a short', async () => {
    const short = { ...signal, side: 'short' as const, proposedStop: 401 };
    const result = await new AlwaysAcceptClient().reason({
      instrument: MSFT,
      signal: short,
      proposal: buildProposal(short, MSFT, DEFAULT_RISK),
      context,
      features,
      risk: DEFAULT_RISK,
      now: NOON,
    });
    expect(result.ticket.action).toBe('SELL');
  });
});
