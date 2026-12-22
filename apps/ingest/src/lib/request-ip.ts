import { resolveClientIp } from '@ai-agents-observability/access';
import type { Context } from 'hono';

import type { AppEnv } from '../types';

/**
 * The client address of a request, or null when there is none to trust.
 *
 * The X-Forwarded-For rule is the shared one, so TRUSTED_PROXY_COUNT means the same here
 * as in web and mcp. The socket peer comes from the Bun server, which Bun.serve passes as
 * the second fetch argument and Hono exposes as `c.env`; there is none under
 * `app.request()` in tests unless the test supplies it.
 */
export function clientIp(
  c: Pick<Context<AppEnv>, 'env' | 'req'>,
  trustedProxyCount: number | undefined,
): string | null {
  const server = c.env as { requestIP?: (r: Request) => { address: string } | null } | undefined;
  const peer = server?.requestIP?.(c.req.raw)?.address;
  return resolveClientIp(c.req.raw.headers, trustedProxyCount ?? 0, peer);
}
