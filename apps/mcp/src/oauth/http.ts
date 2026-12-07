import { OAuthError } from '@ai-agents-observability/oauth';
import type { Context, MiddlewareHandler } from 'hono';

import { clientIp, consumeIp, proxyCountWatch, type RateRule } from '../lib/rate-limit';
import type { OAuthDeps } from './deps';

/** Body caps. Registration JSON and token forms are tiny; anything bigger is hostile. */
export const MAX_FORM_BYTES = 16 * 1024;
export const MAX_JSON_BYTES = 16 * 1024;

export const MINUTE_MS = 60_000;
export const HOUR_MS = 3_600_000;

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store', Pragma: 'no-cache' } as const;

/** Headers for every response from the OAuth surface. */
const BASE_SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

/** Security headers on every response. `/oauth/*` additionally gets no-store. */
export function securityHeaders(opts: { noStore: boolean }): MiddlewareHandler {
  return async (c, next): Promise<void> => {
    await next();
    for (const [k, v] of Object.entries(BASE_SECURITY_HEADERS)) {
      c.res.headers.set(k, v);
    }
    if (opts.noStore) {
      for (const [k, v] of Object.entries(NO_STORE_HEADERS)) {
        c.res.headers.set(k, v);
      }
    }
  };
}

/** Public, credential-less documents (metadata, JWKS): any origin may read them. */
export const publicCors: MiddlewareHandler = async (c, next): Promise<Response | undefined> => {
  if (c.req.method === 'OPTIONS') {
    return new Response(null, {
      headers: {
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Max-Age': '86400',
      },
      status: 204,
    });
  }
  await next();
  c.res.headers.set('Access-Control-Allow-Origin', '*');
  return undefined;
};

/**
 * CORS for the POST endpoints, driven by MCP_ALLOWED_ORIGINS. Native and CLI
 * clients send no Origin and are unaffected. A browser Origin outside the list
 * simply gets no CORS headers (the browser blocks the read); the request itself is
 * still served, because the endpoints authenticate by possession, not by origin.
 */
export function allowListCors(getDeps: () => Promise<OAuthDeps>): MiddlewareHandler {
  return async (c, next): Promise<Response | undefined> => {
    const origin = c.req.header('origin');
    const allowed =
      origin !== undefined && (await getDeps()).config.mcp_allowed_origins.includes(origin);
    if (c.req.method === 'OPTIONS') {
      const headers: Record<string, string> = { Vary: 'Origin' };
      if (allowed && origin) {
        headers['Access-Control-Allow-Origin'] = origin;
        headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
        headers['Access-Control-Allow-Headers'] = 'Content-Type';
        headers['Access-Control-Max-Age'] = '600';
      }
      return new Response(null, { headers, status: 204 });
    }
    await next();
    c.res.headers.append('Vary', 'Origin');
    if (allowed && origin) {
      c.res.headers.set('Access-Control-Allow-Origin', origin);
    }
    return undefined;
  };
}

/** The rate-limit key unit for this request's client. */
export function requestIp(c: Context, deps: OAuthDeps): string {
  // Bun.serve calls fetch(request, server), which Hono exposes as `c.env`. It is
  // absent under app.request (tests). Not imported from hono/bun: that adapter
  // needs the Bun global at import time.
  let peer: string | undefined;
  try {
    const server = c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
    peer = server?.requestIP?.(c.req.raw)?.address;
  } catch {
    // No socket peer available.
  }
  proxyCountWatch.check(c.req.raw.headers, deps.config.trusted_proxy_count, (obj, msg) =>
    deps.logger.warn(obj, msg),
  );
  return clientIp(c.req.raw.headers, deps.config.trusted_proxy_count, peer);
}

export function oauthJsonError(
  c: Context,
  err: OAuthError,
  extraHeaders: Record<string, string> = {},
): Response {
  return c.json(err.toJSON(), err.status as 400, { ...NO_STORE_HEADERS, ...extraHeaders });
}

export function tooManyRequests(c: Context, retryAfterS: number): Response {
  return c.json(
    { error: 'temporarily_unavailable', error_description: 'rate limit exceeded' },
    429,
    { ...NO_STORE_HEADERS, 'Retry-After': String(retryAfterS) },
  );
}

/** Consume one token for `key`; a 429 response when none is left. */
export function limitOrResponse(
  c: Context,
  deps: OAuthDeps,
  key: string,
  rule: RateRule,
): Response | null {
  const d = deps.limiter.consume(key, rule);
  return d.allowed ? null : tooManyRequests(c, d.retryAfterS);
}

/**
 * Per-IP variant of `limitOrResponse`: charges the client's /64 (or IPv4) bucket and,
 * for IPv6, the enclosing /48 ceiling. `ip` is the key from `requestIp`.
 */
export function limitIpOrResponse(
  c: Context,
  deps: OAuthDeps,
  prefix: string,
  ip: string,
  rule: RateRule,
): Response | null {
  const d = consumeIp(
    deps.limiter,
    prefix,
    ip,
    rule,
    deps.config.mcp_rate_ipv6_prefix_ceiling_multiplier,
  );
  return d.allowed ? null : tooManyRequests(c, d.retryAfterS);
}

export class BodyTooLargeError extends Error {}

/**
 * Read at most `max` bytes of the request body as text. Rejects on a declared
 * Content-Length over the cap before reading, and again while streaming, so a
 * chunked or lying client cannot buffer more than `max` bytes.
 */
export async function readBoundedText(req: Request, max: number): Promise<string> {
  const declared = req.headers.get('content-length');
  if (declared !== null) {
    const n = Number(declared);
    if (!Number.isFinite(n) || n < 0 || n > max) {
      throw new BodyTooLargeError();
    }
  }
  if (!req.body) {
    return '';
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(all);
}

export function mediaType(req: Request): string {
  return (req.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
}

export type FormResult =
  | { ok: true; params: Map<string, string> }
  | { ok: false; error: OAuthError; status: number };

/**
 * Parse an application/x-www-form-urlencoded body. A parameter that appears more
 * than once is rejected (RFC 6749 section 3.2), as is any other content type.
 */
export async function readForm(req: Request): Promise<FormResult> {
  if (mediaType(req) !== 'application/x-www-form-urlencoded') {
    return {
      error: new OAuthError(
        'invalid_request',
        'content type must be application/x-www-form-urlencoded',
      ),
      ok: false,
      status: 400,
    };
  }
  let text: string;
  try {
    text = await readBoundedText(req, MAX_FORM_BYTES);
  } catch (err) {
    if (err instanceof BodyTooLargeError) {
      return {
        error: new OAuthError('invalid_request', 'request body too large', 413),
        ok: false,
        status: 413,
      };
    }
    throw err;
  }
  const params = new Map<string, string>();
  for (const [k, v] of new URLSearchParams(text)) {
    if (params.has(k)) {
      return {
        error: new OAuthError('invalid_request', `duplicate parameter: ${k.slice(0, 40)}`),
        ok: false,
        status: 400,
      };
    }
    params.set(k, v);
  }
  return { ok: true, params };
}

/** Escape text for an HTML body. */
export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}
