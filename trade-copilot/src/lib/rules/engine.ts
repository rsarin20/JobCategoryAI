import type { DailyCounters, Instrument, MarketContext, SignalEvent } from '@/lib/types';
import type { RiskConfig } from '@/lib/config/risk';
import type { Features } from '@/lib/signals/features';
import { regimeAllows } from '@/lib/context/regime';
import { buildProposal, type TradeProposal } from '@/lib/risk/sizing';
import { budgetRemaining, sessionGate } from '@/lib/risk/limits';

/**
 * Deterministic gate between the signal engine and the LLM.
 *
 * Everything expensive or irreversible happens downstream of this file, so it is written to say no
 * cheaply and often: a candidate must survive the session gate, the event guard, the cooldown, the
 * regime check and a target-reachability check before a single token is spent on it.
 */

export interface RuleEngineMemory {
  /** epoch ms of the last escalation, keyed `SYMBOL:setup`. */
  lastTriggerAt: Record<string, number>;
  /** Symbols with a live recommendation — one position per ticker. */
  openSymbols: string[];
}

export function emptyMemory(): RuleEngineMemory {
  return { lastTriggerAt: {}, openSymbols: [] };
}

export interface RuleInput {
  now: number;
  instrument: Instrument;
  features: Features;
  signals: SignalEvent[];
  context: MarketContext;
  counters: DailyCounters;
  risk: RiskConfig;
  memory: RuleEngineMemory;
}

export interface RuleDecision {
  escalate: boolean;
  signal: SignalEvent | null;
  proposal: TradeProposal | null;
  /** Why each candidate was dropped, in evaluation order. Rendered in the UI and the tick log. */
  rejections: string[];
  sessionStatus: ReturnType<typeof sessionGate>['status'];
}

/** Counter-trend candidates need to be this good before the regime check is waived. */
const EXCEPTIONAL_STRENGTH = 0.8;

export function evaluate(input: RuleInput): RuleDecision {
  const { now, instrument, signals, context, counters, risk, memory } = input;
  const rejections: string[] = [];

  const gate = sessionGate(now, counters, risk);
  if (!gate.allowed) {
    return { escalate: false, signal: null, proposal: null, rejections: gate.reasons, sessionStatus: gate.status };
  }

  const decline = (reasons: string[]): RuleDecision => ({
    escalate: false,
    signal: null,
    proposal: null,
    rejections: reasons,
    sessionStatus: gate.status,
  });

  if (context.entriesBlocked) return decline(context.blockReasons);

  if (memory.openSymbols.includes(instrument.symbol)) {
    return decline([`${instrument.symbol} already has a live recommendation — one position per ticker`]);
  }

  if (signals.length === 0) return decline([]);

  const atr = input.features.atr14;
  if (atr !== null && atr < instrument.minAtr) {
    return decline([
      `${instrument.symbol} ATR ${atr.toFixed(2)} below the ${instrument.minAtr} floor — the session lacks the range for ${instrument.targetR}R`,
    ]);
  }

  const remaining = budgetRemaining(counters, risk);
  // Strongest first: if two setups fire on the same bar, only the best one is worth an LLM call.
  const ranked = [...signals].sort((a, b) => b.strength - a.strength);

  for (const signal of ranked) {
    const key = `${signal.symbol}:${signal.setup}`;
    const last = memory.lastTriggerAt[key];
    if (last !== undefined && now - last < risk.cooldownMin * 60_000) {
      const waited = Math.round((now - last) / 60_000);
      rejections.push(`${signal.setup} cooling down (${waited}/${risk.cooldownMin}m)`);
      continue;
    }

    if (!regimeAllows(context.regime.regime, signal.side) && signal.strength < EXCEPTIONAL_STRENGTH) {
      rejections.push(
        `${signal.setup} ${signal.side} fights a ${context.regime.regime} tape and is not exceptional (strength ${signal.strength.toFixed(2)})`,
      );
      continue;
    }

    const proposal = buildProposal(signal, instrument, risk, { budgetRemaining: remaining });
    if (proposal.rejection) {
      rejections.push(`${signal.setup}: ${proposal.rejection}`);
      continue;
    }

    return { escalate: true, signal, proposal, rejections, sessionStatus: gate.status };
  }

  return decline(rejections);
}

/** Records an escalation so the cooldown and one-per-ticker rules see it on the next tick. */
export function noteEscalation(memory: RuleEngineMemory, signal: SignalEvent, now: number): RuleEngineMemory {
  return {
    lastTriggerAt: { ...memory.lastTriggerAt, [`${signal.symbol}:${signal.setup}`]: now },
    openSymbols: memory.openSymbols.includes(signal.symbol)
      ? memory.openSymbols
      : [...memory.openSymbols, signal.symbol],
  };
}

export function releaseSymbol(memory: RuleEngineMemory, symbol: string): RuleEngineMemory {
  return { ...memory, openSymbols: memory.openSymbols.filter((s) => s !== symbol) };
}
