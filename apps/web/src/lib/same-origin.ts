import { jsonError } from './api-logging';
import { getConfig } from './config';
import { logger } from './logger';
import { getRequestId } from './request-context';

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host;
  } catch {
    return null;
  }
}

function hostOf(url: string | undefined): string | null {
  return url ? originHost(url) : null;
}

/**
 * True when a page of this app sent the request. SameSite=Lax cookies are still sent from a
 * sibling subdomain, so every POST that acts on the session cookie, or sets it, needs this.
 *
 * `Sec-Fetch-Site` decides when the browser sends it (any HTTPS or localhost deployment): a page
 * cannot forge it. Over plain HTTP the `Origin` host has to match a host this app is reached by.
 * A page can set neither `Host` nor, without a CORS preflight, `X-Forwarded-Host`. A request with
 * neither signal is refused: every current browser sends `Origin` on a POST.
 */
export function isSameOriginRequest(headers: Pick<Headers, 'get'>): boolean {
  const site = headers.get('sec-fetch-site');
  if (site !== null) {
    return site === 'same-origin';
  }
  const origin = headers.get('origin');
  const host = origin ? originHost(origin) : null;
  if (!host) {
    return false;
  }
  return [
    headers.get('host'),
    headers.get('x-forwarded-host'),
    hostOf(getConfig().appBaseUrl),
  ].includes(host);
}

/**
 * Without `Sec-Fetch-Site` (plain HTTP), a proxy that rewrites `Host` makes our own pages look
 * cross-site, and nobody can sign in. Say how to fix that, since the browser only sees a 403.
 */
function logOriginMismatch(headers: Pick<Headers, 'get'>): void {
  const origin = headers.get('origin');
  if (headers.get('sec-fetch-site') !== null || !origin) {
    return;
  }
  logger.warn(
    {
      appBaseUrl: getConfig().appBaseUrl ?? null,
      hint: `If ${origin} is where users open this app, set APP_BASE_URL to it, or have the reverse proxy pass the original Host or X-Forwarded-Host.`,
      host: headers.get('host'),
      origin,
      reqId: getRequestId(),
    },
    'auth.origin_mismatch',
  );
}

/**
 * The refusal for a cross-site POST, or null when the request may proceed. `json: true` also
 * requires a JSON content type, which a cross-site HTML form cannot send.
 */
export function refuseCrossSite(request: Request, opts: { json?: boolean } = {}): Response | null {
  if (!isSameOriginRequest(request.headers)) {
    logOriginMismatch(request.headers);
    return jsonError('Cross-site request refused', 403);
  }
  if (opts.json && !request.headers.get('content-type')?.startsWith('application/json')) {
    return jsonError('Expected application/json', 415);
  }
  return null;
}
