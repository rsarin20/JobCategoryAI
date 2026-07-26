import type { DailyCounters, Recommendation } from '@/lib/types';
import type { RuleEngineMemory } from '@/lib/rules/engine';
import { emptyMemory } from '@/lib/rules/engine';

/**
 * Persistence for the recommendation log and the daily risk counters.
 *
 * The log is append-only by contract: recommendations are added and their status fields patched,
 * never deleted or rewritten. That is what makes "measure your realized 3R hit rate" possible — a
 * log you can edit is a log that will eventually flatter you.
 */

export interface StoreSnapshot {
  /** ET session date, YYYY-MM-DD. */
  sessionDate: string;
  counters: DailyCounters;
  memory: RuleEngineMemory;
  recommendations: Recommendation[];
  /** Append-only audit trail of every tick that did something. */
  log: LogEntry[];
}

export interface LogEntry {
  t: number;
  kind: 'tick' | 'trigger' | 'recommendation' | 'block' | 'error';
  symbol?: string;
  message: string;
  detail?: Record<string, unknown>;
}

export interface Store {
  readonly name: string;
  load(sessionDate: string): Promise<StoreSnapshot>;
  save(snapshot: StoreSnapshot): Promise<void>;
}

export function freshSnapshot(sessionDate: string): StoreSnapshot {
  return {
    sessionDate,
    counters: {
      sessionDate,
      tradesRecommended: 0,
      realizedR: 0,
      realizedLoss: 0,
      llmCalls: 0,
      blockedReason: null,
    },
    memory: emptyMemory(),
    recommendations: [],
    log: [],
  };
}

/** Keeps the log from growing without bound inside a single session. */
export const MAX_LOG_ENTRIES = 500;

export function appendLog(snapshot: StoreSnapshot, entry: LogEntry): StoreSnapshot {
  const log = [...snapshot.log, entry];
  return { ...snapshot, log: log.slice(Math.max(0, log.length - MAX_LOG_ENTRIES)) };
}

/**
 * Process-memory store. Correct for the always-on worker and for local development; on Vercel it
 * survives only as long as a warm lambda, which is why a KV store is required for the cron
 * deployment. `createStore` picks automatically and the health route reports which one is live.
 */
export class MemoryStore implements Store {
  readonly name = 'memory';
  private snapshots = new Map<string, StoreSnapshot>();

  async load(sessionDate: string): Promise<StoreSnapshot> {
    return this.snapshots.get(sessionDate) ?? freshSnapshot(sessionDate);
  }

  async save(snapshot: StoreSnapshot): Promise<void> {
    this.snapshots.set(snapshot.sessionDate, snapshot);
  }
}

export interface KvConfig {
  url: string;
  token: string;
  fetchImpl?: typeof fetch;
  /** Days before a session's state expires. */
  ttlDays?: number;
}

/**
 * Upstash / Vercel KV REST store. Uses the generic command endpoint so it works with either
 * product's REST API without a client dependency.
 */
export class KvStore implements Store {
  readonly name = 'kv';
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly config: KvConfig) {
    this.fetchImpl = config.fetchImpl ?? fetch;
  }

  private key(sessionDate: string): string {
    return `trade-copilot:session:${sessionDate}`;
  }

  private async command(args: (string | number)[]): Promise<unknown> {
    const res = await this.fetchImpl(this.config.url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.config.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(args),
      cache: 'no-store',
    });
    if (!res.ok) throw new Error(`KV command failed: ${res.status} ${await res.text()}`);
    const body = (await res.json()) as { result?: unknown };
    return body.result;
  }

  async load(sessionDate: string): Promise<StoreSnapshot> {
    const raw = await this.command(['GET', this.key(sessionDate)]);
    if (typeof raw !== 'string' || raw.length === 0) return freshSnapshot(sessionDate);
    try {
      return JSON.parse(raw) as StoreSnapshot;
    } catch {
      // A corrupt value must not wedge the session; start clean and let the log record it.
      return freshSnapshot(sessionDate);
    }
  }

  async save(snapshot: StoreSnapshot): Promise<void> {
    const ttlSeconds = (this.config.ttlDays ?? 30) * 24 * 3600;
    await this.command(['SET', this.key(snapshot.sessionDate), JSON.stringify(snapshot), 'EX', ttlSeconds]);
  }
}

let singleton: Store | null = null;

/** One store per process. KV when configured, process memory otherwise. */
export function createStore(config: { kvUrl: string | null; kvToken: string | null }): Store {
  if (singleton) return singleton;
  singleton =
    config.kvUrl && config.kvToken
      ? new KvStore({ url: config.kvUrl, token: config.kvToken })
      : new MemoryStore();
  return singleton;
}

/** Test seam — drops the cached singleton. */
export function resetStore(): void {
  singleton = null;
}
