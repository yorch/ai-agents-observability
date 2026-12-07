import { isIP } from 'node:net';
import { resolveClientIp } from '@ai-agents-observability/access';

import { getConfig } from './config';

function configuredProxyCount(explicit?: number): number {
  if (explicit !== undefined) {
    return explicit;
  }
  // getConfig() can throw during tests when env vars are not set; treat that as
  // "unconfigured" (no proxy trusted).
  try {
    return getConfig().trustedProxyCount ?? 0;
  } catch {
    return 0;
  }
}

/**
 * The client IP derived ONLY from the trusted-proxy chain, or null. Same derivation as
 * `apps/mcp` (`resolveClientIp`, packages/access): with N = TRUSTED_PROXY_COUNT proxies the
 * Nth `X-Forwarded-For` entry from the RIGHT; with N = 0 nothing is trusted. Web has no
 * socket peer (Next route handlers do not expose one), so an unusable header yields null.
 * `X-Real-IP` is never read. Use this wherever the value is evidence (audit rows of
 * security-relevant approvals); the actor must not be able to choose it.
 */
export function trustedClientIp(headers: Headers, trustedProxyCount?: number): string | null {
  return resolveClientIp(headers, configuredProxyCount(trustedProxyCount));
}

/**
 * Best-effort client IP for audit logging and login rate limiting.
 *
 * Behind trusted proxies (TRUSTED_PROXY_COUNT > 0) this IS `trustedClientIp`. When the
 * count is unset or 0, `X-Forwarded-For` is ignored (client-controlled) and the
 * documented legacy fallback applies: `X-Real-IP`, set by a reverse proxy, if it is a
 * valid IP, else null. That fallback is spoofable when web is exposed directly (the
 * shipped compose default), which is why login throttling also keys on the email alone
 * (see login-rate-limit.ts) and why security evidence uses `trustedClientIp` instead.
 *
 * Changed from the earlier implementation, which took hop `length - count - 1` (one hop
 * left of the real client behind a proxy that appends to X-Forwarded-For, so the
 * client-chosen entry) and fell back to `X-Real-IP` also when the count was set. Both
 * moved to the mcp semantics above; every caller (audit rows, login/token rate limits,
 * device poll) gets the corrected hop.
 */
export function clientIp(headers: Headers, trustedProxyCount?: number): string | null {
  const count = configuredProxyCount(trustedProxyCount);
  if (count > 0) {
    return trustedClientIp(headers, count);
  }
  const real = headers.get('x-real-ip')?.trim();
  return real && isIP(real) ? real : null;
}
