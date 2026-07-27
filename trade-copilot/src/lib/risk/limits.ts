import type { DailyCounters, Instrument, RiskAdjustment, TradeTicket } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import { etParts } from '@/lib/time';
import { round2 } from '@/lib/signals/indicators';
import { positionSize, priceAtR, rrRatio, type TradeProposal } from './sizing';

/**
 * Code-enforced risk limits. These run AFTER the LLM and override it.
 *
 * The LLM is a reasoning layer, not a risk manager: it may decline a trade, but it may not size
 * one, loosen a stop, or talk its way past a daily limit. Anything it returns that conflicts with
 * this file is rewritten or rejected, and the change is recorded in `adjustments` so the UI can
 * show exactly what the machine overruled.
 */

export interface SessionGate {
  allowed: boolean;
  reasons: string[];
  status: 'PRE_OPEN' | 'ACTIVE' | 'WINDING_DOWN' | 'BLOCKED' | 'CLOSED';
}

/** Are new recommendations permitted at all right now? Checked before any LLM call is made. */
export function sessionGate(now: number, counters: DailyCounters, risk: RiskConfig): SessionGate {
  const parts = etParts(now);
  const reasons: string[] = [];

  if (parts.weekday === 0 || parts.weekday === 6) {
    return { allowed: false, reasons: ['weekend — market closed'], status: 'CLOSED' };
  }
  if (parts.minuteOfDay < 9 * 60 + 30) {
    return { allowed: false, reasons: ['pre-market — no new entries'], status: 'PRE_OPEN' };
  }
  if (parts.minuteOfDay >= 16 * 60) {
    return { allowed: false, reasons: ['after the close — flatten and stand down'], status: 'CLOSED' };
  }

  if (counters.realizedLoss >= risk.dailyMaxLoss) {
    reasons.push(`daily loss budget spent ($${counters.realizedLoss.toFixed(0)} of $${risk.dailyMaxLoss})`);
  }
  if (counters.tradesRecommended >= risk.maxTradesPerDay) {
    reasons.push(`max trades reached (${counters.tradesRecommended}/${risk.maxTradesPerDay})`);
  }
  if (counters.llmCalls >= risk.maxLlmCallsPerDay) {
    reasons.push(`LLM call ceiling reached (${counters.llmCalls}/${risk.maxLlmCallsPerDay})`);
  }
  if (parts.minuteOfDay >= risk.noNewSetupsAfterMin) {
    reasons.push('past the no-new-setups cutoff — DAY-only, nothing carried overnight');
  }

  if (reasons.length > 0) return { allowed: false, reasons, status: 'BLOCKED' };
  return {
    allowed: true,
    reasons: [],
    status: parts.minuteOfDay >= risk.windDownAfterMin ? 'WINDING_DOWN' : 'ACTIVE',
  };
}

export function budgetRemaining(counters: DailyCounters, risk: RiskConfig): number {
  return Math.max(0, risk.dailyMaxLoss - counters.realizedLoss);
}

export interface EnforcementResult {
  /** The ticket after code corrections. STAND_ASIDE when the trade cannot be made compliant. */
  ticket: TradeTicket;
  adjustments: RiskAdjustment[];
  /** Set when the ticket was downgraded to STAND_ASIDE. */
  rejection: string | null;
  dollarRisk: number;
  dollarReward: number;
}

/** Entry may drift from the signal price by at most this fraction of 1R before it is a new trade. */
const ENTRY_DRIFT_R = 0.3;

export function enforceRisk(
  ticket: TradeTicket,
  proposal: TradeProposal,
  instrument: Instrument,
  risk: RiskConfig,
  counters: DailyCounters,
): EnforcementResult {
  const adjustments: RiskAdjustment[] = [];
  const side = proposal.side;

  const standAside = (reason: string): EnforcementResult => ({
    ticket: { ...ticket, action: 'STAND_ASIDE', size_shares: 0, rr_ratio: 0 },
    adjustments,
    rejection: reason,
    dollarRisk: 0,
    dollarReward: 0,
  });

  if (ticket.action === 'STAND_ASIDE') {
    return { ticket: { ...ticket, size_shares: 0 }, adjustments, rejection: null, dollarRisk: 0, dollarReward: 0 };
  }

  // The LLM must not flip the direction the signal engine identified.
  const expectedAction = side === 'long' ? 'BUY' : 'SELL';
  if (ticket.action !== expectedAction) {
    return standAside(`LLM returned ${ticket.action} against a ${side} signal`);
  }

  const working: TradeTicket = { ...ticket, ticker: instrument.symbol, time_in_force: 'DAY' };

  // --- Entry: must stay within a fraction of 1R of the price the signal fired at.
  const oneR = Math.abs(proposal.entry - proposal.stop);
  if (Math.abs(working.entry - proposal.entry) > ENTRY_DRIFT_R * oneR) {
    adjustments.push({
      field: 'entry',
      from: working.entry,
      to: proposal.entry,
      reason: 'entry drifted more than 0.3R from the trigger price',
    });
    working.entry = proposal.entry;
  }

  // --- Stop: code owns the stop. Loosening it to manufacture reward is the one thing never allowed.
  if (round2(working.stop) !== round2(proposal.stop)) {
    const llmRisk = Math.abs(working.entry - working.stop);
    adjustments.push({
      field: 'stop',
      from: working.stop,
      to: proposal.stop,
      reason:
        llmRisk > oneR
          ? 'LLM widened the stop; the structural stop stands'
          : 'LLM tightened the stop into the noise; the structural stop stands',
    });
    working.stop = proposal.stop;
  }

  if (side === 'long' && working.stop >= working.entry) return standAside('stop is not below a long entry');
  if (side === 'short' && working.stop <= working.entry) return standAside('stop is not above a short entry');

  // --- Target: must be at least the instrument's R multiple away, to a real level.
  const requestedRr = rrRatio(working.entry, working.stop, working.target, side);
  if (requestedRr < instrument.targetR) {
    adjustments.push({
      field: 'target',
      from: working.target,
      to: proposal.target,
      reason: `rr ${requestedRr} below the ${instrument.targetR}:1 floor for ${instrument.symbol}`,
    });
    working.target = proposal.target;
  }
  working.rr_ratio = rrRatio(working.entry, working.stop, working.target, side);
  if (working.rr_ratio < instrument.targetR) {
    return standAside(`cannot reach ${instrument.targetR}R from this structure`);
  }

  // --- Size: always recomputed. The LLM's number is never used.
  const remaining = budgetRemaining(counters, risk);
  const size = positionSize(working.entry, working.stop, {
    equity: risk.equity,
    riskPct: risk.riskPct,
    budgetRemaining: remaining,
    maxNotionalMultiple: risk.maxNotionalMultiple,
  });
  if (size.shares !== working.size_shares) {
    adjustments.push({
      field: 'size_shares',
      from: working.size_shares,
      to: size.shares,
      reason: size.cappedBy
        ? `sized by code, trimmed by ${size.cappedBy}`
        : `sized by code from the 1R stop at ${(risk.riskPct * 100).toFixed(2)}% of equity`,
    });
    working.size_shares = size.shares;
  }
  if (size.shares < 1) return standAside('position size rounds to zero shares under the risk limits');
  if (size.dollarRisk > remaining + 0.01) {
    return standAside(`trade risks $${size.dollarRisk.toFixed(0)} against $${remaining.toFixed(0)} of budget left`);
  }

  // --- Scale-out: a plan is mandatory, because 3R is only realized if partials are taken.
  if (!working.scale_out || working.scale_out.length === 0) {
    adjustments.push({
      field: 'scale_out',
      from: 'none',
      to: `${proposal.scaleOut[0]?.pct}% @ ${proposal.scaleOut[0]?.at_R}R`,
      reason: 'every ticket carries a scale-out plan',
    });
    working.scale_out = proposal.scaleOut;
  }
  const badLeg = working.scale_out.find((leg) => leg.at_R <= 0 || leg.at_R >= instrument.targetR);
  if (badLeg) {
    adjustments.push({
      field: 'scale_out',
      from: `${badLeg.pct}% @ ${badLeg.at_R}R`,
      to: `${proposal.scaleOut[0]?.pct}% @ ${proposal.scaleOut[0]?.at_R}R`,
      reason: 'scale-out must sit between entry and target',
    });
    working.scale_out = proposal.scaleOut;
  }

  working.confidence = Math.max(0, Math.min(1, working.confidence));

  return {
    ticket: working,
    adjustments,
    rejection: null,
    dollarRisk: round2(size.shares * Math.abs(working.entry - working.stop)),
    dollarReward: round2(size.shares * Math.abs(working.target - working.entry)),
  };
}

/** Human-readable scale-out chip, e.g. "50% @ 1.5R (101.40) -> stop to breakeven -> runner to 3R". */
export function describeScaleOut(ticket: TradeTicket, side: 'long' | 'short', targetR: number): string {
  const legs = ticket.scale_out
    .map((leg) => `${leg.pct}% @ ${leg.at_R}R (${priceAtR(ticket.entry, ticket.stop, side, leg.at_R).toFixed(2)})`)
    .join(', ');
  return `${legs} → stop to breakeven → runner to ${targetR}R (${ticket.target.toFixed(2)})`;
}
