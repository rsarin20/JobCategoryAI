import { NextResponse } from 'next/server';
import { getServices } from '@/lib/server/services';
import { assertNoClientExposedSecrets } from '@/lib/config/env';
import { anySetupApproved, backtestGeneratedAt } from '@/lib/backtest/gate';
import { sessionDateKey } from '@/lib/time';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Provider connectivity and configuration health.
 *
 * Never returns a key, a prefix of a key, or anything derived from one — only whether each
 * credential is present and whether the provider answers.
 */
export async function GET(): Promise<NextResponse> {
  const checks: Record<string, { ok: boolean; detail: string }> = {};

  try {
    assertNoClientExposedSecrets();
    checks.secrets = { ok: true, detail: 'no credential is exposed to the client bundle' };
  } catch (error) {
    // A leaked key is the one failure worth shouting about, so it short-circuits the whole route.
    return NextResponse.json(
      { ok: false, checks: { secrets: { ok: false, detail: (error as Error).message } } },
      { status: 500 },
    );
  }

  const services = getServices();

  checks.config = {
    ok: services.missing.length === 0,
    detail: services.missing.length === 0 ? 'all required keys present' : `missing: ${services.missing.join(', ')}`,
  };
  checks.cron = {
    ok: Boolean(services.env.cronSecret),
    detail: services.env.cronSecret ? 'tick route is authenticated' : 'CRON_SECRET unset — tick route will refuse to run',
  };
  checks.store = {
    ok: services.store.name === 'kv',
    detail:
      services.store.name === 'kv'
        ? 'KV store configured'
        : 'in-process store only — state will not survive between serverless invocations',
  };
  checks.llm = {
    ok: services.llm !== null,
    detail: services.llm ? `reasoning client ready (${services.llm.model})` : 'ANTHROPIC_API_KEY unset',
  };
  checks.news = { ok: services.news.name !== 'none', detail: `news feed: ${services.news.name}` };
  checks.backtest = {
    ok: anySetupApproved(),
    detail: anySetupApproved()
      ? `approvals generated ${backtestGeneratedAt()}`
      : 'no setup has passed the backtest gate — the dashboard will hold every recommendation back',
  };

  try {
    const bars = await services.marketData.getBars({ symbol: 'SPY', limit: 5 });
    checks.marketData = {
      ok: bars.length > 0,
      detail: bars.length > 0 ? `${services.marketData.name}: ${bars.length} bars` : `${services.marketData.name}: no bars returned`,
    };
  } catch (error) {
    checks.marketData = { ok: false, detail: `${services.marketData.name}: ${(error as Error).message}` };
  }

  const ok = Object.values(checks).every((check) => check.ok);
  return NextResponse.json(
    { ok, sessionDate: sessionDateKey(Date.now()), checks },
    { status: ok ? 200 : 503 },
  );
}
