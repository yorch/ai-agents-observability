import { WEB_CHANNEL } from '@ai-agents-observability/access';
import { revokeHookToken, webActionPolicy } from '@ai-agents-observability/actions';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { currentUser } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { clientIp } from '@/lib/request-meta';

const RevokeBody = z.object({
  tokenId: z.string().uuid(),
});

export const POST = withRouteLogging('auth.token.revoke', async (request: Request) => {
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
    const out = await revokeHookToken(
      {
        actor: { channel: WEB_CHANNEL, userId: user.id },
        allRunsDb: () => {
          throw new Error('this action does not read across run kinds');
        },
        db: getPrisma(),
        meta: {
          ip: clientIp(request.headers),
          requestId: getRequestId(),
          userAgent: request.headers.get('user-agent'),
        },
        now: () => new Date(),
        policy: webActionPolicy(),
      },
      { tokenId },
    );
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
