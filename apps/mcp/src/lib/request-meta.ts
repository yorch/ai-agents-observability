import type { RequestMeta } from '@ai-agents-observability/access';
import type { Context } from 'hono';

import { clientIp } from './rate-limit';

const REQUEST_ID_RE = /^[A-Za-z0-9._-]{8,64}$/;

export function newRequestId(): string {
  return crypto.randomUUID();
}

/**
 * A caller-supplied `X-Request-Id`, kept ONLY for log correlation: it is untrusted, bounded
 * (short token of safe characters) and never reaches the audit context row, a dedupe key or
 * a count. Anything else is dropped.
 */
export function clientRequestIdFrom(headers: Headers): string | undefined {
  const supplied = headers.get('x-request-id');
  return supplied && REQUEST_ID_RE.test(supplied) ? supplied : undefined;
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

export type McpRequestMeta = RequestMeta & {
  /** Server-minted for EVERY request. The only id the audit log, dedupe and counts use. */
  requestId: string;
  /** Untrusted caller header, bounded; logs only. */
  clientRequestId?: string;
  ip: string;
};

/**
 * Per-request metadata for audit rows and logs: the client IP (honouring
 * `TRUSTED_PROXY_COUNT`; X-Real-IP is never read), the user agent and a SERVER-MINTED
 * request id (a caller cannot choose it: durable per-call caps count distinct ids).
 */
export function buildRequestMeta(
  c: Pick<Context, 'env' | 'req'>,
  trustedProxyCount: number,
): McpRequestMeta {
  const headers = c.req.raw.headers;
  const ua = headers.get('user-agent');
  const clientRequestId = clientRequestIdFrom(headers);
  return {
    ...(clientRequestId ? { clientRequestId } : {}),
    ip: clientIp(headers, trustedProxyCount, peerAddress(c)),
    requestId: newRequestId(),
    userAgent: ua ? ua.slice(0, 256) : null,
  };
}
