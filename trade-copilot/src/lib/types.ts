/**
 * Core domain types shared by every layer (data -> signals -> context -> rules -> LLM -> UI).
 *
 * Standing reminder encoded in the type system: nothing here describes an order that can be
 * submitted. A `Recommendation` is a hypothesis for a human to review, never an instruction to a
 * broker. There is no execution client in this repo and there must never be one.
 */

export type InstrumentType = 'single_stock' | 'index_etf';

export interface Instrument {
  symbol: string;
  name: string;
  type: InstrumentType;
  /**
   * Reward-to-risk target for this instrument. 3 for single stocks; index ETFs may be tuned to 2
   * because intraday range rarely supports 3R (see README "Instrument awareness").
   */
  targetR: number;
  /** Minimum ATR(14) in dollars for the session to be worth trading at `targetR`. */
  minAtr: number;
  /** Ticks smaller than this are noise for level comparisons. */
  tickSize: number;
}

/** One OHLCV bar. `t` is the bar's OPEN time in epoch milliseconds (UTC). */
export interface Bar {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}

export type Side = 'long' | 'short';

export type SetupId = 'opening_range_breakout' | 'vwap_reclaim' | 'ema_pullback_continuation';

/**
 * Emitted by a pure setup function when its deterministic conditions are met on the just-closed
 * bar. It proposes a stop from structure/ATR — never a target-first number.
 */
export interface SignalEvent {
  setup: SetupId;
  symbol: string;
  /** Close time of the bar that triggered (epoch ms). */
  t: number;
  side: Side;
  /** Reference entry price (the close of the trigger bar). */
  price: number;
  /** Risk-defining level. Distance from `price` is 1R. */
  proposedStop: number;
  /**
   * Nearest real technical obstacle in the trade's direction (prior high/low, ORB extension,
   * session extreme). Used to decide whether `targetR` is reachable before resistance.
   */
  nextObstacle: number | null;
  /** 0..1 heuristic quality score. Used for ordering, never as a standalone trigger. */
  strength: number;
  /** Human/LLM readable facts that fired the setup. */
  evidence: Record<string, number | string | boolean>;
}

export type Regime = 'risk_on' | 'neutral' | 'risk_off';

export interface TrendSnapshot {
  symbol: string;
  last: number;
  vwap: number | null;
  ema9: number | null;
  ema20: number | null;
  /** +1 above VWAP and rising, -1 below and falling, 0 mixed. */
  direction: -1 | 0 | 1;
  changePct: number;
}

export interface RegimeSnapshot {
  regime: Regime;
  spy: TrendSnapshot | null;
  qqq: TrendSnapshot | null;
  xlk: TrendSnapshot | null;
  vix: number | null;
  reasons: string[];
}

export interface Headline {
  id: string;
  /** null = market-wide headline. */
  symbols: string[];
  /** epoch ms */
  t: number;
  source: string;
  title: string;
  url: string;
  summary?: string;
}

export type EventKind = 'earnings' | 'fomc' | 'cpi' | 'nfp' | 'jobless_claims' | 'other';

export interface EventFlag {
  kind: EventKind;
  label: string;
  /** epoch ms of the event. */
  t: number;
  scope: 'ticker' | 'market';
  symbol?: string;
  minutesUntil: number;
  /** True when we are inside the configured no-new-entry window around the event. */
  blocking: boolean;
}

/** Compact, structured context handed to the LLM. Keep it small — it is prompt payload. */
export interface MarketContext {
  asOf: number;
  regime: RegimeSnapshot;
  headlines: Headline[];
  events: EventFlag[];
  /** True when an event guard forbids NEW entries right now. */
  entriesBlocked: boolean;
  blockReasons: string[];
}

export interface ScaleOutLeg {
  at_R: number;
  pct: number;
}

/** The LLM's JSON contract. Mirrored (and enforced) by `llm/schema.ts`. */
export interface TradeTicket {
  ticker: string;
  action: 'BUY' | 'SELL' | 'STAND_ASIDE';
  entry: number;
  stop: number;
  target: number;
  scale_out: ScaleOutLeg[];
  rr_ratio: number;
  size_shares: number;
  confidence: number;
  rationale: string;
  news_basis: string;
  regime: Regime;
  invalidation: string;
  time_in_force: 'DAY';
}

export type RecommendationValidity =
  | 'ENTRY_IN_RANGE'
  | 'PENDING'
  | 'MISSED'
  | 'EXPIRED'
  | 'INVALIDATED';

export type RecommendationUserState = 'NEW' | 'REVIEWED' | 'DISMISSED';

export interface RiskAdjustment {
  field: string;
  from: number | string;
  to: number | string;
  reason: string;
}

export interface Recommendation {
  id: string;
  createdAt: number;
  /** ET session date key, YYYY-MM-DD. */
  sessionDate: string;
  symbol: string;
  setup: SetupId;
  ticket: TradeTicket;
  validity: RecommendationValidity;
  userState: RecommendationUserState;
  /** Wall-clock ms after which an untriggered recommendation expires. */
  expiresAt: number;
  signals: SignalEvent[];
  regime: Regime;
  headlineIds: string[];
  eventLabels: string[];
  /** Code-side risk-layer edits applied on top of the LLM's answer. */
  adjustments: RiskAdjustment[];
  dollarRisk: number;
  dollarReward: number;
  /** Bars around the trigger, for the card's mini chart. */
  chart: Bar[];
  /** Hypothetical outcome in R, filled in by the review pass / backtest. */
  realizedR?: number;
  /**
   * How the hypothetical trade ended. Kept separate from `validity`, which describes only whether
   * the ticket is still actionable — a trade that ran to target and one that was stopped are both
   * "no longer actionable", and conflating them would make the history log useless.
   */
  outcome?: 'target' | 'stop' | 'breakeven' | 'flat_at_close' | 'never_entered';
}

export interface DailyCounters {
  sessionDate: string;
  tradesRecommended: number;
  /** Sum of hypothetical realized R if every recommendation had been taken. */
  realizedR: number;
  /** Dollars lost if followed, positive number. */
  realizedLoss: number;
  llmCalls: number;
  blockedReason: string | null;
}

export interface SessionState {
  counters: DailyCounters;
  sessionStatus: 'PRE_OPEN' | 'ACTIVE' | 'WINDING_DOWN' | 'BLOCKED' | 'CLOSED';
  maxTrades: number;
  dailyLossBudget: number;
  equity: number;
  riskPct: number;
}
