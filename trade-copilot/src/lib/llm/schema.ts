import { z } from 'zod';
import type { TradeTicket } from '@/lib/types';

/**
 * The LLM's JSON contract, enforced at the boundary.
 *
 * Anything the model returns that does not parse here never reaches the risk layer, let alone the
 * UI. A malformed response is retried once with the validation errors fed back; a second failure is
 * treated as STAND_ASIDE, because "the model is confused" is not a reason to show a trade.
 */

export const scaleOutLegSchema = z.object({
  at_R: z.number().positive().max(10),
  pct: z.number().positive().max(100),
});

export const tradeTicketSchema = z.object({
  ticker: z.string().min(1).max(8),
  action: z.enum(['BUY', 'SELL', 'STAND_ASIDE']),
  entry: z.number().nonnegative(),
  stop: z.number().nonnegative(),
  target: z.number().nonnegative(),
  scale_out: z.array(scaleOutLegSchema).max(3),
  rr_ratio: z.number().min(0).max(50),
  size_shares: z.number().int().min(0),
  confidence: z.number().min(0).max(1),
  rationale: z.string().min(1).max(1200),
  news_basis: z.string().min(1).max(600),
  regime: z.enum(['risk_on', 'neutral', 'risk_off']),
  invalidation: z.string().min(1).max(600),
  time_in_force: z.literal('DAY'),
});

export type ParsedTicket = z.infer<typeof tradeTicketSchema>;

export interface ParseResult {
  ok: boolean;
  ticket: TradeTicket | null;
  errors: string[];
}

/**
 * Parses a model response into a ticket. Tolerates the usual wrappers (```json fences, a leading
 * sentence) because rejecting a well-formed ticket over a stray backtick wastes a real signal.
 */
export function parseTicket(raw: string): ParseResult {
  const candidate = extractJson(raw);
  if (candidate === null) {
    return { ok: false, ticket: null, errors: ['response contained no JSON object'] };
  }

  let json: unknown;
  try {
    json = JSON.parse(candidate);
  } catch (error) {
    return { ok: false, ticket: null, errors: [`invalid JSON: ${(error as Error).message}`] };
  }

  const result = tradeTicketSchema.safeParse(json);
  if (!result.success) {
    return {
      ok: false,
      ticket: null,
      errors: result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    };
  }

  return { ok: true, ticket: result.data satisfies TradeTicket, errors: [] };
}

/** Pulls the first balanced top-level JSON object out of a response. */
function extractJson(raw: string): string | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = fenced?.[1] ?? raw;

  const start = text.indexOf('{');
  if (start === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let i = start; i < text.length; i += 1) {
    const char = text[i] as string;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (char === '{') depth += 1;
    if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  // A `{` with no matching `}` means a truncated response. Return what there is so the JSON parse
  // error names the real problem instead of claiming there was no JSON.
  return text.slice(start);
}

/** A STAND_ASIDE the code can emit without asking the model anything. */
export function standAsideTicket(
  symbol: string,
  regime: TradeTicket['regime'],
  reason: string,
): TradeTicket {
  return {
    ticker: symbol,
    action: 'STAND_ASIDE',
    entry: 0,
    stop: 0,
    target: 0,
    scale_out: [],
    rr_ratio: 0,
    size_shares: 0,
    confidence: 0,
    rationale: reason,
    news_basis: 'none',
    regime,
    invalidation: 'n/a — no position recommended',
    time_in_force: 'DAY',
  };
}
