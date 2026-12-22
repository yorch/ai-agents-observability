import { requestAccountDeletion } from '@ai-agents-observability/actions';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { withRouteLogging } from '@/lib/api-logging';
import { currentUser } from '@/lib/auth';
import { refuseCrossSite } from '@/lib/same-origin';
import { webActionCtx } from '@/lib/web-action-ctx';

export const dynamic = 'force-dynamic';

export const POST = withRouteLogging('me.delete', async (req: NextRequest) => {
  const refused = refuseCrossSite(req, { json: true });
  if (refused) {
    return refused;
  }
  const user = await currentUser();
  if (!user) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const outcome = await requestAccountDeletion(await webActionCtx(user.id), {
    reason: typeof body.reason === 'string' ? body.reason : null,
  });
  if (!outcome.ok && (outcome.code === 'last_admin' || outcome.code === 'conflict')) {
    return NextResponse.json({ error: outcome.message }, { status: 409 });
  }
  if (!outcome.ok) {
    return new NextResponse('Unauthorized', { status: 401 });
  }

  return NextResponse.json({ queued: true });
});
