import type { Bar, Recommendation, RecommendationValidity } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import { simulateTrade } from '@/lib/backtest/simulate';

/**
 * Keeps a live recommendation's validity state honest.
 *
 * A stale ticket is worse than no ticket: the numbers still look actionable long after the entry
 * has gone. Every tick re-derives the state from price, so a card is only green while the trade is
 * genuinely still available.
 */

export interface LifecycleUpdate {
  recommendation: Recommendation;
  /** True when this update moved the recommendation into a terminal state. */
  closed: boolean;
  /** Dollars of hypothetical loss to add to the daily counter (0 for wins/scratches). */
  lossDelta: number;
  /** R added to the hypothetical daily total. */
  rDelta: number;
}

export function isTerminal(validity: RecommendationValidity): boolean {
  return validity === 'MISSED' || validity === 'EXPIRED' || validity === 'INVALIDATED';
}

/**
 * @param bars   Bars for the symbol, oldest first, covering at least the life of the ticket.
 * @param now    Current epoch ms.
 * @param flattenAt Epoch ms of the DAY-only flatten deadline.
 */
export function updateRecommendation(
  recommendation: Recommendation,
  bars: Bar[],
  now: number,
  risk: RiskConfig,
  flattenAt: number,
): LifecycleUpdate {
  if (recommendation.userState === 'DISMISSED' || isTerminal(recommendation.validity)) {
    return { recommendation, closed: false, lossDelta: 0, rDelta: 0 };
  }

  const { ticket } = recommendation;
  const long = ticket.action === 'BUY';
  const side = long ? ('long' as const) : ('short' as const);
  const oneR = Math.abs(ticket.entry - ticket.stop);
  const after = bars.filter((bar) => bar.t >= recommendation.createdAt);

  // Simulate from issue so the hypothetical R shown in history is computed exactly like the backtest.
  const simulation = simulateTrade({
    bars: after,
    side,
    entry: ticket.entry,
    stop: ticket.stop,
    target: ticket.target,
    scaleOut: ticket.scale_out,
    flattenAt,
    costPerShare: risk.costPerShare,
  });

  const settled =
    simulation.outcome === 'target' || simulation.outcome === 'stop' || simulation.outcome === 'breakeven';
  if (settled) {
    const realizedR = simulation.rMultiple;
    const dollars = realizedR * oneR * ticket.size_shares;
    return {
      recommendation: {
        ...recommendation,
        // Red INVALIDATED is reserved for the thesis being wrong; a trade that reached target is
        // simply no longer on offer.
        validity: simulation.outcome === 'stop' ? 'INVALIDATED' : 'EXPIRED',
        realizedR,
        outcome: simulation.outcome,
      },
      closed: true,
      lossDelta: dollars < 0 ? Math.abs(dollars) : 0,
      rDelta: realizedR,
    };
  }

  if (now >= recommendation.expiresAt) {
    return {
      recommendation: {
        ...recommendation,
        validity: 'EXPIRED',
        realizedR: simulation.rMultiple,
        outcome: simulation.outcome,
      },
      closed: true,
      lossDelta: 0,
      rDelta: 0,
    };
  }

  const last = bars[bars.length - 1];
  if (!last) return { recommendation, closed: false, lossDelta: 0, rDelta: 0 };

  const drift = Math.abs(last.c - ticket.entry);
  const validity: RecommendationValidity =
    drift <= risk.entryToleranceR * oneR
      ? 'ENTRY_IN_RANGE'
      : movedAway(last.c, ticket.entry, long)
        ? 'MISSED'
        : 'PENDING';

  return {
    recommendation: { ...recommendation, validity },
    closed: false,
    lossDelta: 0,
    rDelta: 0,
  };
}

/** Price has run in the trade's favour past the entry window — the fill is gone. */
function movedAway(last: number, entry: number, long: boolean): boolean {
  return long ? last > entry : last < entry;
}

export const VALIDITY_LABEL: Record<RecommendationValidity, string> = {
  ENTRY_IN_RANGE: 'Entry in range',
  PENDING: 'Waiting for entry',
  MISSED: 'Price moved — missed',
  EXPIRED: 'Expired',
  INVALIDATED: 'Closed out',
};

/** Seconds of freshness left, for the card's countdown. Never negative. */
export function freshnessSeconds(recommendation: Recommendation, now: number): number {
  return Math.max(0, Math.round((recommendation.expiresAt - now) / 1000));
}
