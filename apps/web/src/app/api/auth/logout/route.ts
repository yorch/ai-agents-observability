import { endWebSessions, refreshTokenUser, verifyAccessToken } from '@ai-agents-observability/auth';
import { cookies } from 'next/headers';
import { NextResponse } from 'next/server';

import { withRouteLogging } from '@/lib/api-logging';
import { logger } from '@/lib/logger';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { refuseCrossSite } from '@/lib/same-origin';
import { COOKIE_ACCESS, clearAuthCookies, getRefreshCookie } from '@/lib/session-cookie';

/** Whose sessions to end: the access token's user, or the refresh token's once that has expired. */
async function signedInUserId(): Promise<string | null> {
  const access = (await cookies()).get(COOKIE_ACCESS)?.value;
  if (access) {
    const payload = await verifyAccessToken(access).catch(() => null);
    if (payload) {
      return payload.userId;
    }
  }
  const refresh = await getRefreshCookie();
  return refresh ? refreshTokenUser(getPrisma(), refresh) : null;
}

export const POST = withRouteLogging('auth.logout', async (request: Request) => {
  const refused = refuseCrossSite(request);
  if (refused) {
    return refused;
  }
  try {
    const userId = await signedInUserId();
    if (userId) {
      // Web sessions only — a web sign-out must NOT revoke the long-lived `hook`
      // token, which would silently kill the developer's CLI telemetry.
      await endWebSessions(getPrisma(), userId);
    }
  } catch (err) {
    // Best-effort revocation — still clear cookies
    logger.warn({ err, reqId: getRequestId() }, 'auth.logout.revoke_failed');
  }

  await clearAuthCookies();
  return new NextResponse(null, { status: 204 });
});
