import { NextResponse } from 'next/server';
import { getServices } from '@/lib/server/services';
import { appendLog } from '@/lib/store';
import { sessionDateKey } from '@/lib/time';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Records the human's decision on a recommendation. The only mutating action the UI has, and it
 * changes nothing about the market — there is no order to place, amend or cancel.
 *
 * The recommendation itself is never rewritten or removed: only `userState` moves, and the change
 * is appended to the log.
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<NextResponse> {
  const { id } = await params;
  const body = (await request.json().catch(() => ({}))) as { action?: string };
  const action = body.action;

  if (action !== 'reviewed' && action !== 'dismissed' && action !== 'copied') {
    return NextResponse.json({ error: 'action must be reviewed, dismissed or copied' }, { status: 400 });
  }

  const services = getServices();
  const sessionDate = sessionDateKey(Date.now());
  const snapshot = await services.store.load(sessionDate);
  const target = snapshot.recommendations.find((r) => r.id === id);
  if (!target) return NextResponse.json({ error: 'no such recommendation' }, { status: 404 });

  const recommendations = snapshot.recommendations.map((r) =>
    r.id === id
      ? { ...r, userState: action === 'dismissed' ? ('DISMISSED' as const) : ('REVIEWED' as const) }
      : r,
  );

  await services.store.save(
    appendLog({ ...snapshot, recommendations }, {
      t: Date.now(),
      kind: 'tick',
      symbol: target.symbol,
      message: `user marked ${id} as ${action}`,
    }),
  );

  return NextResponse.json({ ok: true, id, action });
}
