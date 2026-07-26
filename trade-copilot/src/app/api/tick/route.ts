import { NextResponse } from 'next/server';
import { authorizeCron, getServices } from '@/lib/server/services';
import { runTick } from '@/lib/tick';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * One monitor tick, driven by an external 1-minute cron (Cloudflare Workers Cron Trigger by
 * default — see worker/). Vercel Cron is not used: its minimum granularity and scheduling model do
 * not fit a per-minute market-hours cadence.
 *
 * POST only, and only with the shared secret: this route can spend money.
 */
export async function POST(request: Request): Promise<NextResponse> {
  const services = getServices();

  const auth = authorizeCron(request, services.env);
  if (!auth.ok) return NextResponse.json({ ok: false, error: auth.reason }, { status: 401 });

  if (services.missing.length > 0) {
    return NextResponse.json(
      { ok: false, error: `missing configuration: ${services.missing.join(', ')}` },
      { status: 503 },
    );
  }
  if (!services.llm) {
    return NextResponse.json({ ok: false, error: 'reasoning client unavailable' }, { status: 503 });
  }

  try {
    const result = await runTick({
      now: Date.now(),
      marketData: services.marketData,
      news: services.news,
      calendar: services.calendar,
      llm: services.llm,
      store: services.store,
      risk: services.risk,
      watchlist: services.watchlist,
    });
    return NextResponse.json({ ok: true, result });
  } catch (error) {
    return NextResponse.json({ ok: false, error: (error as Error).message }, { status: 500 });
  }
}

/** GET exists only to make a misconfigured cron obvious rather than silently successful. */
export async function GET(): Promise<NextResponse> {
  return NextResponse.json(
    { ok: false, error: 'the tick route is POST-only; point your cron at POST /api/tick' },
    { status: 405 },
  );
}
