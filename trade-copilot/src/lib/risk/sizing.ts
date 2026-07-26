import type { Instrument, ScaleOutLeg, Side, SignalEvent } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import { round2 } from '@/lib/signals/indicators';

/**
 * Position sizing and the deterministic trade proposal.
 *
 * The downside guarantee lives here, not in the target: size = (equity * risk_pct) / (entry - stop),
 * so every loss is the same known dollar amount regardless of how wide the stop is. The target only
 * decides how big the winners are.
 */

export const DEFAULT_SCALE_OUT: ScaleOutLeg[] = [{ at_R: 1.5, pct: 50 }];

export interface SizeResult {
  shares: number;
  riskPerShare: number;
  dollarRisk: number;
  /** Set when the size was cut below the risk_pct ideal, e.g. by the remaining daily budget. */
  cappedBy: string | null;
}

export interface SizeOptions {
  equity: number;
  riskPct: number;
  /** Dollars of loss budget left today; size is trimmed to fit. */
  budgetRemaining?: number;
  /** Notional ceiling as a multiple of equity. Defaults to 2 (conservative Reg-T intraday). */
  maxNotionalMultiple?: number;
}

export function positionSize(entry: number, stop: number, opts: SizeOptions): SizeResult {
  const riskPerShare = Math.abs(entry - stop);
  if (riskPerShare <= 0) {
    return { shares: 0, riskPerShare: 0, dollarRisk: 0, cappedBy: 'zero-width stop' };
  }

  const idealRisk = opts.equity * opts.riskPct;
  let allowedRisk = idealRisk;
  let cappedBy: string | null = null;

  if (opts.budgetRemaining !== undefined && opts.budgetRemaining < allowedRisk) {
    allowedRisk = Math.max(0, opts.budgetRemaining);
    cappedBy = 'daily loss budget';
  }

  let shares = Math.floor(allowedRisk / riskPerShare);

  const notionalCap = opts.equity * (opts.maxNotionalMultiple ?? 2);
  const maxShares = Math.floor(notionalCap / entry);
  if (shares > maxShares) {
    shares = maxShares;
    cappedBy = 'notional cap';
  }

  return {
    shares: Math.max(0, shares),
    riskPerShare: round2(riskPerShare),
    dollarRisk: round2(Math.max(0, shares) * riskPerShare),
    cappedBy,
  };
}

export function targetFor(entry: number, stop: number, side: Side, rMultiple: number): number {
  const risk = Math.abs(entry - stop);
  return round2(side === 'long' ? entry + risk * rMultiple : entry - risk * rMultiple);
}

export function rrRatio(entry: number, stop: number, target: number, side: Side): number {
  const risk = Math.abs(entry - stop);
  if (risk <= 0) return 0;
  const reward = side === 'long' ? target - entry : entry - target;
  return Number((reward / risk).toFixed(2));
}

/** Price at a given R multiple from entry. Used for scale-out levels and the mini chart. */
export function priceAtR(entry: number, stop: number, side: Side, r: number): number {
  const risk = Math.abs(entry - stop);
  return round2(side === 'long' ? entry + risk * r : entry - risk * r);
}

export interface TradeProposal {
  symbol: string;
  side: Side;
  entry: number;
  stop: number;
  target: number;
  targetR: number;
  rrRatio: number;
  shares: number;
  riskPerShare: number;
  dollarRisk: number;
  dollarReward: number;
  scaleOut: ScaleOutLeg[];
  /** Non-null when code has already decided this cannot be recommended. */
  rejection: string | null;
  /** Price of the scale-out leg, for display. */
  scaleOutPrice: number;
  cappedBy: string | null;
}

/**
 * Builds the deterministic proposal from a signal: stop from the signal's structure, target at the
 * instrument's R multiple, size from the stop. The LLM never invents these numbers — it judges
 * whether the trade is worth taking and may only decline.
 */
export function buildProposal(
  signal: SignalEvent,
  instrument: Instrument,
  risk: RiskConfig,
  opts: { budgetRemaining?: number } = {},
): TradeProposal {
  const entry = signal.price;
  const stop = signal.proposedStop;
  const side = signal.side;
  const targetRMultiple = instrument.targetR;
  const target = targetFor(entry, stop, side, targetRMultiple);
  const size = positionSize(entry, stop, {
    equity: risk.equity,
    riskPct: risk.riskPct,
    budgetRemaining: opts.budgetRemaining,
    maxNotionalMultiple: risk.maxNotionalMultiple,
  });

  let rejection: string | null = null;
  if (size.shares < 1) {
    rejection =
      size.cappedBy === 'daily loss budget'
        ? 'daily loss budget leaves room for fewer than 1 share'
        : 'position size rounds to zero shares';
  }

  // A target beyond a known obstacle is not a target, it is a wish.
  if (!rejection && signal.nextObstacle !== null) {
    const reachesTarget =
      side === 'long' ? signal.nextObstacle >= target : signal.nextObstacle <= target;
    if (!reachesTarget) {
      rejection = `target ${target} sits beyond resistance/support at ${signal.nextObstacle}`;
    }
  }

  const scaleOutLeg = DEFAULT_SCALE_OUT[0] as ScaleOutLeg;

  return {
    symbol: signal.symbol,
    side,
    entry: round2(entry),
    stop: round2(stop),
    target,
    targetR: targetRMultiple,
    rrRatio: rrRatio(entry, stop, target, side),
    shares: size.shares,
    riskPerShare: size.riskPerShare,
    dollarRisk: size.dollarRisk,
    dollarReward: round2(size.shares * Math.abs(target - entry)),
    scaleOut: DEFAULT_SCALE_OUT,
    scaleOutPrice: priceAtR(entry, stop, side, scaleOutLeg.at_R),
    rejection,
    cappedBy: size.cappedBy,
  };
}

/**
 * Expected value per R of the default scale-out plan, given a probability of reaching the target.
 * Shown in the backtest report so the "fewer, bigger winners" claim is measured, not asserted.
 */
export function scaleOutExpectancy(
  pTarget: number,
  pScaleOut: number,
  legs: ScaleOutLeg[] = DEFAULT_SCALE_OUT,
  targetR = 3,
): number {
  const leg = legs[0];
  if (!leg) return Number((pTarget * targetR - (1 - pTarget)).toFixed(3));

  const partial = leg.pct / 100;
  const runner = 1 - partial;
  // Reaching the target implies having passed the scale-out on the way.
  const reachesTarget = Math.min(pTarget, pScaleOut);

  // Three branches:
  //   stopped before the scale-out            -> -1R
  //   scaled out, then stopped at breakeven   -> partial * at_R
  //   scaled out, then ran to target          -> partial * at_R + runner * targetR
  const ev =
    -(1 - pScaleOut) + pScaleOut * partial * leg.at_R + reachesTarget * runner * targetR;
  return Number(ev.toFixed(3));
}
