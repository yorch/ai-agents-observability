import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { COOKIE_ACCESS } from './lib/cookie-names';
import { buildOAuthCsp } from './lib/security-headers';

/**
 * Request header carrying the requested path + query to server components.
 * A page has no other way to learn its own URL, and `redirectToLogin()` needs
 * it so a cookie that is present but no longer valid still round-trips the
 * deep link through /login. Set here, so a client-sent value is overwritten.
 */
export const PATHNAME_HEADER = 'x-pathname';

/**
 * Applied to every consent and approval response (pages and decision routes) by
 * `src/proxy.ts`. `frame-ancestors 'none'` + `X-Frame-Options` stop clickjacking
 * of the approve button. There is deliberately NO `form-action` directive:
 * browsers apply it to the redirect that follows a form POST, which would block
 * the `cursor://` and loopback redirects (DESIGN 1.5).
 */
export const OAUTH_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Cache-Control': 'no-store',
  // The FULL global policy plus frame-ancestors 'none': this header replaces the
  // next.config one, so anything less would drop the global directives (M3).
  'Content-Security-Policy': buildOAuthCsp(),
  Pragma: 'no-cache',
  // Not `no-referrer`: with it a browser sends `Origin: null` on the page's own form POST,
  // and the decision routes refuse `null`. This still tells no other site anything.
  'Referrer-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

export function withOAuthHeaders<T extends Response>(res: T): T {
  for (const [k, v] of Object.entries(OAUTH_SECURITY_HEADERS)) {
    res.headers.set(k, v);
  }
  return res;
}

export function proxy(req: NextRequest) {
  // OAuth consent/approval: clickjacking and caching headers on every response.
  // Their POST decision routes authenticate themselves (currentUser + Origin +
  // nonce) and must never be bounced through /login with a method-preserving
  // redirect, so a non-navigation request passes straight through.
  if (req.nextUrl.pathname.startsWith('/oauth/')) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return withOAuthHeaders(NextResponse.next());
    }
  }
  const response = gate(req);
  return req.nextUrl.pathname.startsWith('/oauth/') ? withOAuthHeaders(response) : response;
}

function gate(req: NextRequest) {
  const destination = req.nextUrl.pathname + req.nextUrl.search;
  const token = req.cookies.get(COOKIE_ACCESS)?.value;
  if (token) {
    const headers = new Headers(req.headers);
    headers.set(PATHNAME_HEADER, destination);
    return NextResponse.next({ request: { headers } });
  }

  const loginUrl = new URL('/login', req.url);
  loginUrl.searchParams.set('next', destination);
  return NextResponse.redirect(loginUrl);
}

// Proxy only does the cookie-presence check — full verification happens
// in server components via `currentUser()`. Avoids running node:crypto at the edge.
export const config = {
  matcher: [
    '/me/:path*',
    '/team/:path*',
    '/org/:path*',
    '/admin/:path*',
    '/oauth/consent/:path*',
    '/oauth/approve/:path*',
  ],
};
