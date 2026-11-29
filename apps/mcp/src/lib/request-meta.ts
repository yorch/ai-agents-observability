import type { RequestMeta } from '@ai-agents-observability/access';
import type { Context } from 'hono';

import { clientIp } from './rate-limit';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export function newRequestId(): string {
  return crypto.randomUUID();
}

/**
 * Accept a caller-supplied `X-Request-Id` only when it is a short token of safe
 * characters (it lands in logs and the audit context row); otherwise mint one.
 */
export function requestIdFrom(headers: Headers): string {
  const supplied = headers.get('x-request-id');
  return supplied && REQUEST_ID_RE.test(supplied) ? supplied : newRequestId();
}

/** The socket peer address when running under Bun.serve (Hono passes `server` as env). */
export function peerAddress(c: Pick<Context, 'env' | 'req'>): string | undefined {
  try {
    const server = c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
    return server?.requestIP?.(c.req.raw)?.address;
  } catch {
    // No socket peer available (tests, other runtimes).
    return undefined;
  }
}

export type McpRequestMeta = RequestMeta & { requestId: string; ip: string };

/**
 * Per-request metadata for audit rows and logs: the client IP (honouring
 * `TRUSTED_PROXY_COUNT`; X-Real-IP is never read), the user agent and a request id.
 */
export function buildRequestMeta(
  c: Pick<Context, 'env' | 'req'>,
  trustedProxyCount: number,
): McpRequestMeta {
  const headers = c.req.raw.headers;
  const ua = headers.get('user-agent');
  return {
    ip: clientIp(headers, trustedProxyCount, peerAddress(c)),
    requestId: requestIdFrom(headers),
    userAgent: ua ? ua.slice(0, 256) : null,
  };
}
