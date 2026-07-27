import type { Bar, ScaleOutLeg, Side } from '@/lib/types';

/**
 * Walks a trade forward bar by bar under the scale-out plan.
 *
 * One source of truth for "how did this recommendation actually do", used by both the backtest
 * harness and the live history log — so the R numbers on the dashboard mean the same thing as the
 * R numbers in the validation report.
 *
 * Conservative assumptions, chosen so the backtest cannot flatter itself:
 *  - When a bar's range contains both the stop and a favourable level, the STOP is assumed to have
 *    been hit first. Intraday bars hide their path; assuming the good outcome is how backtests lie.
 *  - Fills are at the exact level, with a per-share cost subtracted at the end.
 *  - Anything still open at the flatten time exits at that bar's close. Nothing is carried overnight.
 */

export type TradeOutcome = 'target' | 'stop' | 'breakeven' | 'flat_at_close' | 'never_entered';

export interface SimulationInput {
  /** Bars from the trigger onward, oldest first. The first bar is the one AFTER the trigger bar. */
  bars: Bar[];
  side: Side;
  entry: number;
  stop: number;
  target: number;
  scaleOut: ScaleOutLeg[];
  /** Flatten (and stop opening) at this epoch ms — the DAY-only rule. */
  flattenAt: number;
  /** Round-trip cost per share, expressed in dollars. */
  costPerShare?: number;
  /**
   * Entry model. 'immediate' assumes the fill at the quoted entry on the next bar (the live
   * recommendation is issued at a bar close). 'touch' requires price to trade back to the entry.
   */
  entryModel?: 'immediate' | 'touch';
}

export interface SimulationResult {
  outcome: TradeOutcome;
  /** Realized result in R, net of costs. */
  rMultiple: number;
  /** True if the partial was taken and the stop moved to breakeven. */
  scaledOut: boolean;
  /** Epoch ms of the exit, or null if never entered. */
  exitT: number | null;
  exitPrice: number | null;
  barsHeld: number;
  /** Maximum adverse excursion, in R. */
  maeR: number;
  /** Maximum favourable excursion, in R. */
  mfeR: number;
}

export function simulateTrade(input: SimulationInput): SimulationResult {
  const { bars, side, entry, stop, target, flattenAt } = input;
  const risk = Math.abs(entry - stop);
  const long = side === 'long';
  const cost = input.costPerShare ?? 0;

  const empty: SimulationResult = {
    outcome: 'never_entered',
    rMultiple: 0,
    scaledOut: false,
    exitT: null,
    exitPrice: null,
    barsHeld: 0,
    maeR: 0,
    mfeR: 0,
  };
  if (risk <= 0 || bars.length === 0) return empty;

  const leg: ScaleOutLeg | undefined = input.scaleOut[0];
  const partialFraction = leg ? leg.pct / 100 : 0;
  const runnerFraction = 1 - partialFraction;
  const scaleOutPrice = leg ? (long ? entry + risk * leg.at_R : entry - risk * leg.at_R) : null;

  let entered = input.entryModel !== 'touch';
  let scaledOut = false;
  let workingStop = stop;
  let realized = 0; // R already banked from the partial
  let barsHeld = 0;
  let mae = 0;
  let mfe = 0;

  const finish = (
    outcome: TradeOutcome,
    exitPrice: number,
    exitT: number,
    runnerR: number,
  ): SimulationResult => {
    // Costs apply to the whole position: the partial and the runner each pay their way out.
    const costR = risk > 0 ? (cost / risk) * (entered ? 1 : 0) : 0;
    return {
      outcome,
      rMultiple: Number((realized + runnerR * runnerFractionOr1(scaledOut, runnerFraction) - costR).toFixed(3)),
      scaledOut,
      exitT,
      exitPrice: Number(exitPrice.toFixed(2)),
      barsHeld,
      maeR: Number(mae.toFixed(2)),
      mfeR: Number(mfe.toFixed(2)),
    };
  };

  for (const bar of bars) {
    if (!entered) {
      const touched = long ? bar.l <= entry : bar.h >= entry;
      if (!touched) continue;
      entered = true;
    }
    barsHeld += 1;

    const adverse = long ? (entry - bar.l) / risk : (bar.h - entry) / risk;
    const favourable = long ? (bar.h - entry) / risk : (entry - bar.l) / risk;
    mae = Math.max(mae, adverse);
    mfe = Math.max(mfe, favourable);

    const stopHit = long ? bar.l <= workingStop : bar.h >= workingStop;
    const targetHit = long ? bar.h >= target : bar.l <= target;
    const scaleHit = scaleOutPrice !== null && !scaledOut && (long ? bar.h >= scaleOutPrice : bar.l <= scaleOutPrice);

    // Worst case first: within a single bar we cannot know the path, so the stop wins ties.
    if (stopHit) {
      const outcome: TradeOutcome = scaledOut ? 'breakeven' : 'stop';
      const runnerR = scaledOut ? 0 : -1;
      return finish(outcome, workingStop, bar.t + 60_000, runnerR);
    }

    if (scaleHit && scaleOutPrice !== null && leg) {
      scaledOut = true;
      realized = partialFraction * leg.at_R;
      workingStop = entry; // stop to breakeven, exactly as the ticket says
    }

    if (targetHit) {
      const runnerR = (target - entry) / (long ? risk : -risk);
      return finish('target', target, bar.t + 60_000, runnerR);
    }

    if (bar.t + 60_000 >= flattenAt) {
      const runnerR = long ? (bar.c - entry) / risk : (entry - bar.c) / risk;
      return finish('flat_at_close', bar.c, bar.t + 60_000, runnerR);
    }
  }

  if (!entered) return empty;

  const last = bars[bars.length - 1] as Bar;
  const runnerR = long ? (last.c - entry) / risk : (entry - last.c) / risk;
  return finish('flat_at_close', last.c, last.t + 60_000, runnerR);
}

/** After a partial, only the runner's fraction of the position remains exposed. */
function runnerFractionOr1(scaledOut: boolean, runnerFraction: number): number {
  return scaledOut ? runnerFraction : 1;
}
