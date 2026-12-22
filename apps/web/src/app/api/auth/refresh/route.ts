import { RefreshTokenError, rotateRefreshToken } from '@ai-agents-observability/auth';
import { NextResponse } from 'next/server';

import { jsonError, withRouteLogging } from '@/lib/api-logging';
import { logger } from '@/lib/logger';
import { getPrisma } from '@/lib/prisma';
import { getRequestId } from '@/lib/request-context';
import { refuseCrossSite } from '@/lib/same-origin';
import { clearAuthCookies, getRefreshCookie, setAuthCookies } from '@/lib/session-cookie';

/**
 * The session is over. The access cookie goes too: it can outlive the refresh token by hours, and
 * while it does `/login` sends the browser back to the page whose refresh fails, forever.
 */
async function sessionEnded(error: string): Promise<NextResponse> {
  await clearAuthCookies();
  return jsonError(error, 401);
}

/**
 * 204 refreshed. 401 the session is over and its cookies are cleared. 409 a concurrent refresh
 * already spent this token, so the cookies are left for the winner. 503 could not tell.
 */
export const POST = withRouteLogging('auth.refresh', async (request: Request) => {
  const refused = refuseCrossSite(request);
  if (refused) {
    return refused;
  }
  const refresh = await getRefreshCookie();
  if (!refresh) {
    return sessionEnded('No refresh token');
  }

  try {
    const { access, refresh: newRefresh } = await rotateRefreshToken(getPrisma(), refresh);
    await setAuthCookies(access, newRefresh);
    return new NextResponse(null, { status: 204 });
  } catch (err) {
    const reqId = getRequestId();
    if (!(err instanceof RefreshTokenError)) {
      logger.error({ err, reqId }, 'auth.refresh.failed');
      return jsonError('Could not refresh the session', 503);
    }
    logger.warn({ err, reason: err.reason, reqId }, 'auth.refresh.refused');
    return err.reason === 'race'
      ? jsonError('Token already rotated', 409)
      : sessionEnded('Session ended');
  }
});
