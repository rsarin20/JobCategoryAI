import { describe, expect, it, vi } from 'vitest';
import { appendLog, freshSnapshot, KvStore, MAX_LOG_ENTRIES, MemoryStore } from './index';
import { assertNoClientExposedSecrets } from '@/lib/config/env';

describe('assertNoClientExposedSecrets', () => {
  it('passes for an environment with no public credentials', () => {
    expect(() =>
      assertNoClientExposedSecrets({ ANTHROPIC_API_KEY: 'x', NEXT_PUBLIC_APP_NAME: 'copilot' }),
    ).not.toThrow();
  });

  it('throws when an API key is exposed to the client bundle', () => {
    expect(() => assertNoClientExposedSecrets({ NEXT_PUBLIC_ANTHROPIC_API_KEY: 'x' })).toThrow(
      /never carry the NEXT_PUBLIC_ prefix/,
    );
  });

  it('catches secrets, tokens and passwords too', () => {
    for (const name of ['NEXT_PUBLIC_ALPACA_SECRET', 'NEXT_PUBLIC_KV_TOKEN', 'NEXT_PUBLIC_DB_PASSWORD']) {
      expect(() => assertNoClientExposedSecrets({ [name]: 'x' })).toThrow();
    }
  });

  it('names every offending variable', () => {
    try {
      assertNoClientExposedSecrets({ NEXT_PUBLIC_A_KEY: '1', NEXT_PUBLIC_B_SECRET: '2' });
      throw new Error('should have thrown');
    } catch (error) {
      expect((error as Error).message).toContain('NEXT_PUBLIC_A_KEY');
      expect((error as Error).message).toContain('NEXT_PUBLIC_B_SECRET');
    }
  });
});

describe('MemoryStore', () => {
  it('returns a fresh snapshot for an unseen session', async () => {
    const snapshot = await new MemoryStore().load('2024-03-05');
    expect(snapshot.recommendations).toEqual([]);
    expect(snapshot.counters.tradesRecommended).toBe(0);
  });

  it('round-trips a saved snapshot', async () => {
    const store = new MemoryStore();
    const snapshot = freshSnapshot('2024-03-05');
    await store.save({ ...snapshot, counters: { ...snapshot.counters, llmCalls: 4 } });
    expect((await store.load('2024-03-05')).counters.llmCalls).toBe(4);
  });

  it('keeps sessions separate', async () => {
    const store = new MemoryStore();
    await store.save({ ...freshSnapshot('2024-03-05'), counters: { ...freshSnapshot('2024-03-05').counters, llmCalls: 9 } });
    expect((await store.load('2024-03-06')).counters.llmCalls).toBe(0);
  });
});

describe('appendLog', () => {
  it('appends without mutating the input', () => {
    const snapshot = freshSnapshot('2024-03-05');
    const next = appendLog(snapshot, { t: 1, kind: 'tick', message: 'hello' });
    expect(snapshot.log).toHaveLength(0);
    expect(next.log).toHaveLength(1);
  });

  it('caps the log length', () => {
    let snapshot = freshSnapshot('2024-03-05');
    for (let i = 0; i < MAX_LOG_ENTRIES + 25; i += 1) {
      snapshot = appendLog(snapshot, { t: i, kind: 'tick', message: `entry ${i}` });
    }
    expect(snapshot.log).toHaveLength(MAX_LOG_ENTRIES);
    // Oldest entries are the ones dropped; the newest must survive.
    expect(snapshot.log[snapshot.log.length - 1]?.message).toBe(`entry ${MAX_LOG_ENTRIES + 24}`);
  });
});

describe('KvStore', () => {
  it('reads a stored snapshot through the REST command endpoint', async () => {
    const fetchImpl = vi.fn(async () =>
      new Response(JSON.stringify({ result: JSON.stringify({ ...freshSnapshot('2024-03-05'), sessionDate: '2024-03-05' }) })),
    ) as unknown as typeof fetch;
    const store = new KvStore({ url: 'https://kv.example', token: 't', fetchImpl });
    expect((await store.load('2024-03-05')).sessionDate).toBe('2024-03-05');
  });

  it('starts clean rather than wedging on a corrupt value', async () => {
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ result: 'not json' }))) as unknown as typeof fetch;
    const store = new KvStore({ url: 'https://kv.example', token: 't', fetchImpl });
    expect((await store.load('2024-03-05')).recommendations).toEqual([]);
  });

  it('sends an expiry with every write', async () => {
    const calls: string[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      calls.push(String(init.body));
      return new Response(JSON.stringify({ result: 'OK' }));
    }) as unknown as typeof fetch;
    const store = new KvStore({ url: 'https://kv.example', token: 't', fetchImpl, ttlDays: 7 });
    await store.save(freshSnapshot('2024-03-05'));
    expect(calls[0]).toContain('"EX"');
    expect(calls[0]).toContain(String(7 * 24 * 3600));
  });

  it('surfaces a transport failure instead of silently losing state', async () => {
    const fetchImpl = vi.fn(async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
    const store = new KvStore({ url: 'https://kv.example', token: 't', fetchImpl });
    await expect(store.save(freshSnapshot('2024-03-05'))).rejects.toThrow(/KV command failed/);
  });
});
