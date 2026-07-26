import type { Instrument, MarketContext, SignalEvent } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import type { TradeProposal } from '@/lib/risk/sizing';
import type { Features } from '@/lib/signals/features';
import { contextForPrompt } from '@/lib/context/buildContext';
import { formatEt } from '@/lib/time';

/**
 * Prompt construction.
 *
 * The model's job is narrow on purpose: a deterministic rule already fired, and code has already
 * computed entry/stop/target/size. The model decides whether this specific trade, in this specific
 * tape, is worth a human's attention — and explains why. It cannot make the trade bigger, wider, or
 * longer-lived than the code allows, so the prompt tells it plainly that its only real power is to
 * say no.
 */

export function systemPrompt(risk: RiskConfig): string {
  return `You are the reasoning layer of a RECOMMENDATION-ONLY intraday trade co-pilot.

Your output is reviewed by a human who decides whether to place the trade manually. You never place
trades, and no system downstream of you does either.

NON-NEGOTIABLE RULES

1. DAY ONLY. time_in_force is always "DAY". Nothing is held overnight. If the setup needs more than
   the remaining session to work, return STAND_ASIDE.
2. RISK-REWARD FLOOR. The target must be at least the instrument's required R multiple away from
   entry AND must sit at or before a real technical level (prior high/low, session extreme, opening
   range extension, round number with history). If price would have to punch through resistance or
   support to reach that target, return STAND_ASIDE. Never invent a target just to satisfy the
   ratio, and NEVER tighten or widen the stop to manufacture one.
3. THE STOP IS NOT YOURS. The stop is derived from market structure by code. Use the value given.
   If you believe it is wrong, return STAND_ASIDE and say so in the rationale.
4. SIZE IS NOT YOURS. Position size is recomputed by code from the stop and the account's
   ${(risk.riskPct * 100).toFixed(2)}% risk budget. Echo the number you are given.
5. RESPECT THE REGIME. No new longs in a risk_off tape and no new shorts in a risk_on tape unless
   the setup is exceptional, and if you take one, name the exception in the rationale.
6. EVENT WINDOWS. If context reports entries_blocked, return STAND_ASIDE and cite the event.
7. CITE YOUR NEWS. news_basis names the specific headline (or condition) that informed the call, or
   the literal string "none". Never imply a headline you were not shown.
8. STAND ASIDE IS A GOOD ANSWER. Weak, conflicting or thin signals mean STAND_ASIDE. A forced trade
   is worse than no trade. You are measured on the quality of what you decline, not the volume of
   what you recommend.

CONTEXT ON THE STRATEGY
At a 3:1 reward-to-risk target the break-even hit rate is roughly 25% before costs, so most of these
trades lose a small, fixed amount and a few pay for all of them. That is by design. It only works if
every loss really is one unit of risk, which is why rules 3 and 4 exist.

OUTPUT
Reply with a single JSON object and nothing else. No prose, no code fences, no trailing commentary:

{
  "ticker": string,
  "action": "BUY" | "SELL" | "STAND_ASIDE",
  "entry": number,
  "stop": number,
  "target": number,
  "scale_out": [{"at_R": number, "pct": number}],
  "rr_ratio": number,
  "size_shares": integer,
  "confidence": number between 0 and 1,
  "rationale": "2-3 sentences on why this trade, now",
  "news_basis": "the headline or condition that informed this, or 'none'",
  "regime": "risk_on" | "neutral" | "risk_off",
  "invalidation": "what would prove this thesis wrong",
  "time_in_force": "DAY"
}

For STAND_ASIDE, set entry/stop/target/rr_ratio/size_shares to 0 and explain the refusal in
rationale.`;
}

export interface UserPromptInput {
  instrument: Instrument;
  signal: SignalEvent;
  proposal: TradeProposal;
  context: MarketContext;
  features: Features;
  risk: RiskConfig;
  now: number;
}

export function userPrompt(input: UserPromptInput): string {
  const { instrument, signal, proposal, features, risk, now } = input;

  const payload = {
    now_et: formatEt(now),
    minutes_to_close: Math.max(0, 390 - features.minutesSinceOpen),
    instrument: {
      ticker: instrument.symbol,
      type: instrument.type,
      required_rr: instrument.targetR,
      note:
        instrument.type === 'index_etf'
          ? 'Index ETF: company-level news is irrelevant. Only macro conditions and the regime move it, and its intraday range is compressed, so demand a genuinely trending tape.'
          : 'Single stock: company headlines matter and idiosyncratic risk is real.',
    },
    trigger: {
      setup: signal.setup,
      side: signal.side,
      fired_at_et: formatEt(signal.t),
      evidence: signal.evidence,
      strength: Number(signal.strength.toFixed(2)),
      next_obstacle: signal.nextObstacle,
    },
    bar: {
      open: features.last.o,
      high: features.last.h,
      low: features.last.l,
      close: features.last.c,
      volume: features.last.v,
    },
    indicators: {
      vwap: round(features.vwap),
      ema9: round(features.ema9),
      ema20: round(features.ema20),
      ema50: round(features.ema50),
      rsi14: round(features.rsi14, 1),
      atr14: round(features.atr14),
      rel_volume: round(features.relVol, 2),
      session_high: features.sessionHigh,
      session_low: features.sessionLow,
      opening_range: features.or15 ? { high: features.or15.high, low: features.or15.low } : null,
      prior_session_high: features.priorSessionHigh,
      prior_session_low: features.priorSessionLow,
    },
    proposed_ticket: {
      entry: proposal.entry,
      stop: proposal.stop,
      target: proposal.target,
      rr_ratio: proposal.rrRatio,
      size_shares: proposal.shares,
      scale_out: proposal.scaleOut,
      dollar_risk: proposal.dollarRisk,
      dollar_reward: proposal.dollarReward,
    },
    context: contextForPrompt(input.context),
    risk_rules: {
      risk_pct_of_equity: risk.riskPct,
      max_trades_per_day: risk.maxTradesPerDay,
      daily_max_loss: risk.dailyMaxLoss,
      no_new_setups_after_et: minutesToEt(risk.noNewSetupsAfterMin),
    },
  };

  return `Evaluate this triggered setup and return the JSON ticket.

${JSON.stringify(payload, null, 2)}`;
}

function round(value: number | null, digits = 2): number | null {
  if (value === null) return null;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function minutesToEt(minuteOfDay: number): string {
  const h = Math.floor(minuteOfDay / 60);
  const m = minuteOfDay % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Fed back to the model when its first answer failed schema validation. */
export function repairPrompt(errors: string[]): string {
  return `Your previous reply did not satisfy the JSON contract:
${errors.map((e) => `- ${e}`).join('\n')}

Reply again with a single valid JSON object and nothing else.
Do not change your decision to fit the schema — if the honest answer is STAND_ASIDE, say STAND_ASIDE.`;
}
