import { createHash } from 'node:crypto';
import { cookies } from 'next/headers';

import {
  COOKIE_ACCESS,
  COOKIE_NEXT,
  COOKIE_REFRESH,
  COOKIE_REFRESH_LEGACY,
  COOKIE_STATE,
} from './cookie-names';

export { COOKIE_ACCESS, COOKIE_NEXT, COOKIE_REFRESH, COOKIE_STATE };

const IS_PROD = process.env.NODE_ENV === 'production';

// Wide enough for sign-out to read the token it has to end, as well as refresh.
const REFRESH_COOKIE_PATH = '/api/auth';
const LEGACY_REFRESH_COOKIE_PATH = '/api/auth/refresh';

// Only same-origin absolute paths are accepted as post-login redirects.
// Browsers normalise `\` to `/` and strip tab/CR/LF inside URLs, so `/\evil.example`,
// `/\t/evil.example` and `/%5Cevil.example` can all resolve to another origin even
// though they start with a single `/`. We therefore reject backslashes and control
// characters (raw or percent-encoded, decoded repeatedly), a protocol-relative
// prefix (raw or encoded), and finally confirm the value still parses as the same
// origin as a placeholder base.
const NEXT_BASE = 'http://next.invalid';
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control chars is the point
const UNSAFE_NEXT_CHARS = /[\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function percentDecodeBytes(input: string): string {
  return input.replace(/%([0-9a-f]{2})/gi, (_m, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

const NEXT_DECODE_ROUNDS = 5;

export function sanitizeNext(value: string | null | undefined): string | null {
  if (!value || typeof value !== 'string') {
    return null;
  }
  // Raw checks on the whole value.
  if (UNSAFE_NEXT_CHARS.test(value) || !value.startsWith('/') || value.startsWith('//')) {
    return null;
  }
  // Encoded checks on the path only (up to `?`/`#`), decoded repeatedly so
  // double-encoding (`%255C`) cannot hide a backslash or a leading `//`.
  let path = value.split(/[?#]/, 1)[0] ?? '';
  let converged = false;
  for (let i = 0; i < NEXT_DECODE_ROUNDS; i++) {
    const decoded = percentDecodeBytes(path);
    if (UNSAFE_NEXT_CHARS.test(decoded) || decoded.startsWith('//')) {
      return null;
    }
    if (decoded === path) {
      converged = true;
      break;
    }
    path = decoded;
  }
  // F6: fail closed. A value still changing after the last round hides more
  // encoding layers than we are willing to inspect.
  if (!converged) {
    return null;
  }
  try {
    const u = new URL(value, NEXT_BASE);
    // `/..//evil.com` normalises to pathname `//evil.com`: anything that rebuilds a
    // Location from the pathname would emit a protocol-relative URL. Reject, and
    // return the NORMALISED form so what is stored is what was checked.
    if (u.origin !== NEXT_BASE || u.pathname.startsWith('//')) {
      return null;
    }
    return u.pathname + u.search + u.hash;
  } catch {
    return null;
  }
}

export function hashState(state: string): string {
  return createHash('sha256').update(state).digest('hex');
}

function expireRefreshCookie(
  jar: Awaited<ReturnType<typeof cookies>>,
  name: string,
  path: string,
): void {
  jar.set(name, '', { httpOnly: true, maxAge: 0, path, sameSite: 'lax', secure: IS_PROD });
}

export async function setAuthCookies(access: string, refresh: string) {
  const jar = await cookies();
  jar.set(COOKIE_ACCESS, access, {
    httpOnly: true,
    maxAge: 8 * 60 * 60,
    path: '/',
    sameSite: 'lax',
    secure: IS_PROD,
  });
  jar.set(COOKIE_REFRESH, refresh, {
    httpOnly: true,
    maxAge: 90 * 24 * 60 * 60,
    path: REFRESH_COOKIE_PATH,
    sameSite: 'lax',
    secure: IS_PROD,
  });
  expireRefreshCookie(jar, COOKIE_REFRESH_LEGACY, LEGACY_REFRESH_COOKIE_PATH);
}

export async function clearAuthCookies() {
  const jar = await cookies();
  jar.delete(COOKIE_ACCESS);
  expireRefreshCookie(jar, COOKIE_REFRESH, REFRESH_COOKIE_PATH);
  expireRefreshCookie(jar, COOKIE_REFRESH_LEGACY, LEGACY_REFRESH_COOKIE_PATH);
}

export async function setStateCookie(stateHash: string) {
  const jar = await cookies();
  jar.set(COOKIE_STATE, stateHash, {
    httpOnly: true,
    maxAge: 10 * 60,
    path: '/api/auth/callback',
    sameSite: 'lax',
    secure: IS_PROD,
  });
}

export async function getStateCookie(): Promise<string | undefined> {
  const jar = await cookies();
  return jar.get(COOKIE_STATE)?.value;
}

export async function clearOAuthCookies() {
  const jar = await cookies();
  const options = {
    httpOnly: true,
    maxAge: 0,
    path: '/api/auth/callback',
    sameSite: 'lax' as const,
    secure: IS_PROD,
  };
  jar.set(COOKIE_STATE, '', options);
  jar.set(COOKIE_NEXT, '', options);
}

export async function setNextCookie(next: string) {
  const jar = await cookies();
  jar.set(COOKIE_NEXT, next, {
    httpOnly: true,
    maxAge: 10 * 60,
    path: '/api/auth/callback',
    sameSite: 'lax',
    secure: IS_PROD,
  });
}

export async function consumeNextCookie(): Promise<string | null> {
  const jar = await cookies();
  const value = jar.get(COOKIE_NEXT)?.value;
  if (value) {
    jar.set(COOKIE_NEXT, '', {
      httpOnly: true,
      maxAge: 0,
      path: '/api/auth/callback',
      sameSite: 'lax',
      secure: IS_PROD,
    });
  }
  return sanitizeNext(value);
}

export async function getRefreshCookie(): Promise<string | undefined> {
  const jar = await cookies();
  return (jar.get(COOKIE_REFRESH) ?? jar.get(COOKIE_REFRESH_LEGACY))?.value;
}
