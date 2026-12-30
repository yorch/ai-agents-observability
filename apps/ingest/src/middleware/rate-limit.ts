import { ipRateKey, UNKNOWN_IP } from '@ai-agents-observability/access';
import type { MiddlewareHandler } from 'hono';

import { clientIp } from '../lib/request-ip';
import type { AppEnv } from '../types';

const WINDOW_MS = 60_000;
const LIMIT = 1_000;

type WindowEntry = { count: number; windowStart: number };

const MAX_TRACKED_IPS = 10_000;

export function rateLimitMiddleware(
  trustedProxyCount?: number,
  /** Test seam: how many keys are tracked. */
  maxTracked = MAX_TRACKED_IPS,
): MiddlewareHandler<AppEnv> {
  const windows = new Map<string, WindowEntry>();

  function pruneStale(now: number): void {
    for (const [k, v] of windows) {
      if (now - v.windowStart >= WINDOW_MS) {
        windows.delete(k);
      }
    }
  }

  return async (c, next) => {
    // The shared key, as web and mcp use: an IPv6 client is one /64, not one address.
    // Keyed on the raw address, a client rotating through its /64 got a fresh
    // 1,000-request window per address and this limit never applied to it.
    const address = clientIp(c, trustedProxyCount);
    const ip = address ? ipRateKey(address) : UNKNOWN_IP;
    const now = Date.now();
    const entry = windows.get(ip);

    if (!entry || now - entry.windowStart >= WINDOW_MS) {
      if (windows.size >= maxTracked) {
        pruneStale(now);
      }
      // Re-inserted, so the map stays in window-start order and its first key is the oldest.
      windows.delete(ip);
      // A real cap: when pruning freed nothing, the oldest window goes. Without this the
      // map grew past the limit while every new key paid for a full scan.
      while (windows.size >= maxTracked) {
        const oldest = windows.keys().next().value;
        if (oldest === undefined) {
          break;
        }
        windows.delete(oldest);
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
