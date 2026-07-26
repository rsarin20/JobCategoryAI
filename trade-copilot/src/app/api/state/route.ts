import { NextResponse } from 'next/server';
import { getServices } from '@/lib/server/services';
import { buildDashboard } from '@/lib/server/dashboard';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** Read-only dashboard state. Never triggers an LLM call and never mutates the log. */
export async function GET(): Promise<NextResponse> {
  try {
    const payload = await buildDashboard(getServices());
    return NextResponse.json(payload, { headers: { 'cache-control': 'no-store' } });
  } catch (error) {
    return NextResponse.json({ error: (error as Error).message }, { status: 500 });
  }
}
