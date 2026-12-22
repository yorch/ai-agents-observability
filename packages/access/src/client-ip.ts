import { isIP } from 'node:net';

/**
 * The ONE derivation of a request's client address from `TRUSTED_PROXY_COUNT`, shared by
 * `apps/web`, `apps/ingest` and `apps/mcp` so the same deployment variable means the same
 * thing in all of them.
 *
 * `trustedProxyCount` is the number of reverse proxies in front of the service. Each one
 * appends the address it received the connection from to `X-Forwarded-For`, so with N
 * trusted proxies the real client is the Nth entry from the RIGHT (N = 1 and
 * `XFF: 6.6.6.6, 1.2.3.4` gives `1.2.3.4`; `6.6.6.6` is whatever the client chose to send).
 * Entries further left are client-supplied and ignored. With N <= 0 no header is trusted
 * and the socket peer (when the caller has one) is used. `X-Real-IP` is never consulted
 * here.
 *
 * A header shorter than N, or a chosen entry that is not an IP, means the proxy chain is
 * not what config says: fall back to the socket peer rather than trust it. The result is
 * always a syntactically valid IP (as `node:net` `isIP` sees it) or null, never an
 * arbitrary header string.
 */

/** Drop a port (`1.2.3.4:80`, `[::1]:443`) and surrounding whitespace. */
export function stripPort(raw: string): string {
  const v = raw.trim();
  if (v.startsWith('[')) {
    const end = v.indexOf(']');
    return end > 0 ? v.slice(1, end) : v;
  }
  // "1.2.3.4:5678" (a single colon) carries a port; bare IPv6 has several.
  if (v.includes('.') && v.split(':').length === 2) {
    return v.split(':')[0] ?? v;
  }
  return v;
}

function validIp(raw: string | undefined | null): string | null {
  if (!raw) {
    return null;
  }
  const ip = stripPort(raw);
  return isIP(ip) ? ip : null;
}

export function resolveClientIp(
  headers: Headers,
  trustedProxyCount: number,
  peer?: string | undefined,
): string | null {
  const peerIp = validIp(peer);
  if (!(trustedProxyCount > 0)) {
    return peerIp;
  }
  const entries = (headers.get('x-forwarded-for') ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  const chosen = entries[entries.length - trustedProxyCount];
  return validIp(chosen) ?? peerIp;
}
