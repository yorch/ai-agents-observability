import type { MiddlewareHandler } from 'hono';

import { clientIp } from '../lib/request-ip';
import type { AppEnv } from '../types';

const WINDOW_MS = 60_000;
const LIMIT = 1_000;

type WindowEntry = { count: number; windowStart: number };

const MAX_TRACKED_IPS = 10_000;

export function rateLimitMiddleware(trustedProxyCount?: number): MiddlewareHandler<AppEnv> {
  const windows = new Map<string, WindowEntry>();

  function pruneStale(now: number): void {
    for (const [k, v] of windows) {
      if (now - v.windowStart >= WINDOW_MS) {
        windows.delete(k);
      }
    }
  }

  return async (c, next) => {
    const ip = clientIp(c, trustedProxyCount) ?? 'unknown';
    const now = Date.now();
    const entry = windows.get(ip);

    if (!entry || now - entry.windowStart >= WINDOW_MS) {
      if (windows.size >= MAX_TRACKED_IPS) {
        pruneStale(now);
      }
      windows.set(ip, { count: 1, windowStart: now });
    } else if (entry.count >= LIMIT) {
      const retryAfter = Math.ceil((entry.windowStart + WINDOW_MS - now) / 1000);
      c.header('Retry-After', String(retryAfter));
      return c.json({ error: 'Too Many Requests' }, 429);
    } else {
      entry.count++;
    }

    return await next();
  };
}
