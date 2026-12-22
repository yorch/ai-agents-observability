import { revokeHookToken } from '@ai-agents-observability/actions';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { getRequestId } from '@/lib/request-context';
import { refuseCrossSite } from '@/lib/same-origin';
import { webActionCtx } from '@/lib/web-action-ctx';

const RevokeBody = z.object({
  tokenId: z.string().uuid(),
});

export const POST = withRouteLogging('auth.token.revoke', async (request: Request) => {
  const refused = refuseCrossSite(request, { json: true });
  if (refused) {
    return refused;
  }
  const user = await currentUser();
  if (!user) {
    return jsonError('Unauthorized', 401);
  }

  const parsed = RevokeBody.safeParse(await request.json().catch(() => ({})));
  if (!parsed.success) {
    return jsonError('tokenId is required', 400);
  }

  const { tokenId } = parsed.data;

  try {
    // Ownership, liveness, the update and the HOOK_TOKEN_REVOKED row are one
    // transaction in the domain function.
    const out = await revokeHookToken(await webActionCtx(user.id), { tokenId });
    if (!out.ok) {
      if (out.code === 'not_found') {
        return jsonError('Token not found', 404);
      }
      if (out.code === 'conflict') {
        return jsonError('Token already revoked', 409);
      }
      return jsonError('Revoke failed', 500);
    }
  } catch (err) {
    logger.error({ err, reqId: getRequestId(), tokenId }, 'auth.token.revoke_failed');
    return jsonError('Revoke failed', 500);
  }

  return NextResponse.json({ ok: true });
});
