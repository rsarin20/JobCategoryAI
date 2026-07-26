import Anthropic from '@anthropic-ai/sdk';
import type { TradeTicket } from '@/lib/types';
import { parseTicket, standAsideTicket } from './schema';
import { repairPrompt, systemPrompt, userPrompt, type UserPromptInput } from './prompt';

/**
 * Claude call site. Server-side only — the API key never leaves the server, and this module is only
 * ever imported by API routes and the tick orchestrator.
 */

export interface ReasoningResult {
  ticket: TradeTicket;
  /** Raw text of the accepted response, kept for the audit log. */
  raw: string;
  attempts: number;
  latencyMs: number;
  model: string;
  /** Populated when the model failed the contract and code substituted a STAND_ASIDE. */
  fallbackReason: string | null;
}

export interface ReasoningClient {
  readonly model: string;
  reason(input: UserPromptInput): Promise<ReasoningResult>;
}

export interface AnthropicReasoningConfig {
  apiKey: string;
  model: string;
  maxTokens?: number;
  /** Retries on a malformed answer, over and above the first attempt. */
  maxRepairAttempts?: number;
}

export class AnthropicReasoningClient implements ReasoningClient {
  readonly model: string;
  private readonly client: Anthropic;
  private readonly maxTokens: number;
  private readonly maxRepairAttempts: number;

  constructor(config: AnthropicReasoningConfig) {
    this.client = new Anthropic({ apiKey: config.apiKey });
    this.model = config.model;
    this.maxTokens = config.maxTokens ?? 1200;
    this.maxRepairAttempts = config.maxRepairAttempts ?? 1;
  }

  async reason(input: UserPromptInput): Promise<ReasoningResult> {
    const started = Date.now();
    const system = systemPrompt(input.risk);
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: userPrompt(input) }];

    let attempts = 0;
    let lastErrors: string[] = [];
    let lastRaw = '';

    while (attempts <= this.maxRepairAttempts) {
      attempts += 1;
      const response = await this.client.messages.create({
        model: this.model,
        max_tokens: this.maxTokens,
        // Deterministic-ish: this is a judgement call under fixed rules, not a creative task.
        temperature: 0.2,
        system,
        messages,
      });

      const raw = response.content
        .filter((block): block is Anthropic.TextBlock => block.type === 'text')
        .map((block) => block.text)
        .join('\n');
      lastRaw = raw;

      const parsed = parseTicket(raw);
      if (parsed.ok && parsed.ticket) {
        return {
          ticket: parsed.ticket,
          raw,
          attempts,
          latencyMs: Date.now() - started,
          model: this.model,
          fallbackReason: null,
        };
      }

      lastErrors = parsed.errors;
      messages.push({ role: 'assistant', content: raw });
      messages.push({ role: 'user', content: repairPrompt(parsed.errors) });
    }

    // Two malformed answers in a row is a signal in itself: do not show the human a trade.
    const reason = `model response failed the JSON contract after ${attempts} attempts: ${lastErrors.join('; ')}`;
    return {
      ticket: standAsideTicket(input.instrument.symbol, input.context.regime.regime, reason),
      raw: lastRaw,
      attempts,
      latencyMs: Date.now() - started,
      model: this.model,
      fallbackReason: reason,
    };
  }
}

/**
 * Deterministic stand-in used by the backtest harness and tests.
 *
 * The backtest must exercise the same signal -> rule -> risk path as production, but replaying a
 * year of headlines through a live model would be slow, expensive and non-reproducible. This client
 * accepts every candidate the rule engine escalated, which measures the ENGINE's edge. A backtest
 * run this way is therefore an upper bound on trade count and a lower bound on selectivity: the live
 * system, with Claude declining marginal setups, should trade less, not more.
 */
export class AlwaysAcceptClient implements ReasoningClient {
  readonly model = 'stub:always-accept';

  async reason(input: UserPromptInput): Promise<ReasoningResult> {
    const { proposal, signal, instrument, context } = input;
    return {
      ticket: {
        ticker: instrument.symbol,
        action: signal.side === 'long' ? 'BUY' : 'SELL',
        entry: proposal.entry,
        stop: proposal.stop,
        target: proposal.target,
        scale_out: proposal.scaleOut,
        rr_ratio: proposal.rrRatio,
        size_shares: proposal.shares,
        confidence: Number(signal.strength.toFixed(2)),
        rationale: `Backtest stub: accepted the ${signal.setup} ${signal.side} candidate as the rule engine escalated it.`,
        news_basis: 'none',
        regime: context.regime.regime,
        invalidation: `Structural stop at ${proposal.stop}.`,
        time_in_force: 'DAY',
      },
      raw: '',
      attempts: 0,
      latencyMs: 0,
      model: this.model,
      fallbackReason: null,
    };
  }
}
