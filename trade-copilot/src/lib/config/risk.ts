/**
 * Risk configuration. Every number here is enforced in code (`lib/risk/*`) and rendered in the UI.
 * The LLM is told about these rules but is never trusted to obey them.
 */
export interface RiskConfig {
  /** Account equity used for sizing. */
  equity: number;
  /** Fraction of equity risked per trade at the 1R stop. */
  riskPct: number;
  /** Session stops accepting new recommendations once hypothetical loss reaches this. */
  dailyMaxLoss: number;
  /** Hard cap on recommendations per session. */
  maxTradesPerDay: number;
  /** No NEW setups after this ET time (minutes since midnight ET). */
  noNewSetupsAfterMin: number;
  /** Amber "winding down" banner starts here. */
  windDownAfterMin: number;
  /** Recommendations go stale this many minutes after issue. */
  recommendationTtlMin: number;
  /** Entry is considered "in range" within this fraction of 1R of the quoted entry. */
  entryToleranceR: number;
  /** Minutes around a blocking event where new entries are refused. */
  eventBlackoutMin: number;
  /** Days before an earnings date that new entries are refused for that ticker. */
  earningsBlackoutDays: number;
  /** Hard ceiling on LLM calls per session — cost and rate-limit guard. */
  maxLlmCallsPerDay: number;
  /** Minimum minutes between triggers for the same symbol+setup. */
  cooldownMin: number;
  /** Assumed round-trip cost per share (spread + fees), subtracted in the backtest. */
  costPerShare: number;
  /**
   * Notional ceiling as a multiple of equity. A Reg-T account with >= $25k gets up to 4x intraday
   * buying power; 2x is the deliberately conservative default. Sizing is still driven by the stop —
   * this only stops a very tight stop from implying an absurd share count.
   */
  maxNotionalMultiple: number;
}

export const DEFAULT_RISK: RiskConfig = {
  equity: 25_000,
  riskPct: 0.005, // 0.5% => $125 at risk per trade
  dailyMaxLoss: 375, // three full stops
  maxTradesPerDay: 3,
  noNewSetupsAfterMin: 15 * 60 + 15, // 15:15 ET
  windDownAfterMin: 15 * 60 + 30, // 15:30 ET
  recommendationTtlMin: 10,
  entryToleranceR: 0.25,
  eventBlackoutMin: 30,
  earningsBlackoutDays: 1,
  maxLlmCallsPerDay: 40,
  cooldownMin: 20,
  costPerShare: 0.02,
  maxNotionalMultiple: 2,
};

function num(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Server-side override hook; the UI receives the resolved config from the API, never env vars. */
export function loadRiskConfig(): RiskConfig {
  return {
    ...DEFAULT_RISK,
    equity: num('RISK_EQUITY', DEFAULT_RISK.equity),
    riskPct: num('RISK_PCT', DEFAULT_RISK.riskPct),
    dailyMaxLoss: num('RISK_DAILY_MAX_LOSS', DEFAULT_RISK.dailyMaxLoss),
    maxTradesPerDay: num('RISK_MAX_TRADES', DEFAULT_RISK.maxTradesPerDay),
    maxLlmCallsPerDay: num('RISK_MAX_LLM_CALLS', DEFAULT_RISK.maxLlmCallsPerDay),
    maxNotionalMultiple: num('RISK_MAX_NOTIONAL_MULTIPLE', DEFAULT_RISK.maxNotionalMultiple),
  };
}
