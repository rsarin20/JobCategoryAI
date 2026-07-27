import type { Bar, Regime, RegimeSnapshot, TrendSnapshot } from '@/lib/types';
import { ema, lastOf, vwap } from '@/lib/signals/indicators';

/**
 * Market regime from index structure. Pure: bars in, snapshot out.
 *
 * Why these three: SPY is the market, QQQ is the growth/duration bid, XLK is the sector MSFT
 * actually trades with. For an index_etf on the watchlist this module *is* the news module — a
 * broad ETF has no idiosyncratic story, only the macro tape.
 */

export interface RegimeInput {
  spy?: Bar[];
  qqq?: Bar[];
  xlk?: Bar[];
  /**
   * VIX level. Alpaca does not carry the index itself; a deployment can pass a value from another
   * source or leave it null, in which case regime is decided on index structure alone.
   */
  vix?: number | null;
}

/** Above this, position sizing is not the problem — the tape is. Forces risk_off. */
export const VIX_PANIC = 28;
/** Below this, dip-buying dominates and momentum longs get follow-through. */
export const VIX_CALM = 16;

const WEIGHTS: Record<string, number> = { SPY: 2, QQQ: 1.5, XLK: 1 };

export function trendSnapshot(symbol: string, bars: Bar[] | undefined): TrendSnapshot | null {
  if (!bars || bars.length < 20) return null;
  const closes = bars.map((b) => b.c);
  const last = closes[closes.length - 1] as number;
  const vwapNow = lastOf(vwap(bars));
  const ema9 = lastOf(ema(closes, 9));
  const ema20 = lastOf(ema(closes, 20));
  const first = closes[0] as number;

  let direction: -1 | 0 | 1 = 0;
  if (vwapNow !== null && ema9 !== null && ema20 !== null) {
    if (last > vwapNow && ema9 > ema20) direction = 1;
    else if (last < vwapNow && ema9 < ema20) direction = -1;
  }

  return {
    symbol,
    last,
    vwap: vwapNow,
    ema9,
    ema20,
    direction,
    changePct: first > 0 ? ((last - first) / first) * 100 : 0,
  };
}

export function computeRegime(input: RegimeInput): RegimeSnapshot {
  const spy = trendSnapshot('SPY', input.spy);
  const qqq = trendSnapshot('QQQ', input.qqq);
  const xlk = trendSnapshot('XLK', input.xlk);
  const vix = input.vix ?? null;
  const reasons: string[] = [];

  let score = 0;
  let weight = 0;
  for (const snap of [spy, qqq, xlk]) {
    if (!snap) continue;
    const w = WEIGHTS[snap.symbol] ?? 1;
    score += snap.direction * w;
    weight += w;
    reasons.push(
      `${snap.symbol} ${snap.direction > 0 ? 'above' : snap.direction < 0 ? 'below' : 'mixed vs'} VWAP (${snap.changePct >= 0 ? '+' : ''}${snap.changePct.toFixed(2)}%)`,
    );
  }

  let regime: Regime = 'neutral';
  if (weight === 0) {
    reasons.push('no index data — defaulting to neutral');
  } else {
    const normalized = score / weight; // -1..1
    if (normalized >= 0.6) regime = 'risk_on';
    else if (normalized <= -0.6) regime = 'risk_off';
  }

  if (vix !== null) {
    if (vix >= VIX_PANIC) {
      regime = 'risk_off';
      reasons.push(`VIX ${vix.toFixed(1)} >= ${VIX_PANIC}: forced risk_off`);
    } else if (vix <= VIX_CALM && regime === 'risk_on') {
      reasons.push(`VIX ${vix.toFixed(1)} confirms calm tape`);
    } else {
      reasons.push(`VIX ${vix.toFixed(1)}`);
    }
  }

  return { regime, spy, qqq, xlk, vix, reasons };
}

/**
 * Does the regime permit this direction?
 * Counter-trend longs in risk_off (and shorts in risk_on) are the trades that fail to reach 3R,
 * because the index keeps pulling price back. The rule engine uses this to demote such candidates;
 * the LLM is told the same thing in the system prompt.
 */
export function regimeAllows(regime: Regime, side: 'long' | 'short'): boolean {
  if (regime === 'risk_off' && side === 'long') return false;
  if (regime === 'risk_on' && side === 'short') return false;
  return true;
}
