import { NextResponse } from 'next/server';

import { withRouteLogging } from '@/lib/api-logging';
import { getProvider } from '@/lib/auth-provider';
import { getConfig } from '@/lib/config';
import { logger } from '@/lib/logger';
import { oauthErrorLocation } from '@/lib/oauth-errors';
import { oauthCallbackUrl, publicAppOrigin } from '@/lib/oauth-origin';
import { getRequestId } from '@/lib/request-context';
import { hashState, sanitizeNext, setNextCookie, setStateCookie } from '@/lib/session-cookie';

function buildCallbackUrl(request: Request): string {
  const { appBaseUrl, isProduction } = getConfig();
  return oauthCallbackUrl(
    publicAppOrigin({
      appBaseUrl,
      isProduction,
      requestUrl: request.url,
    }),
  );
}

export const GET = withRouteLogging('auth.login', async (request: Request) => {
  const url = new URL(request.url);
  const next = sanitizeNext(url.searchParams.get('next'));

  let authorize: { state: string; url: string };
  try {
    authorize = await getProvider().startAuthorize(buildCallbackUrl(request));
  } catch (err) {
    // Missing credentials or a bad APP_BASE_URL. The visitor cannot fix it, so say who can.
    logger.error({ err, reqId: getRequestId() }, 'auth.login.not_configured');
    return new NextResponse(null, {
      headers: { location: oauthErrorLocation('not_configured', getRequestId(), next) },
      status: 302,
    });
  }
  const { state, url: redirectUrl } = authorize;
  await setStateCookie(hashState(state));
  if (next) {
    await setNextCookie(next);
  }
  return NextResponse.redirect(redirectUrl);
});
