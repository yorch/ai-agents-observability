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

/** The single shared bucket for an address that is missing or not a valid IP (see `ipRateKey`). */
export const UNKNOWN_IP = 'unknown';

function expandIpv6(ip: string): number[] | null {
  let addr = ip.toLowerCase();
  const zone = addr.indexOf('%');
  if (zone >= 0) {
    addr = addr.slice(0, zone);
  }
  // Embedded IPv4 tail (::ffff:1.2.3.4) becomes two hextets.
  const tail = addr.match(/^(.*:)(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (tail) {
    const [o1, o2, o3, o4] = [tail[2], tail[3], tail[4], tail[5]].map(Number) as [
      number,
      number,
      number,
      number,
    ];
    addr = `${tail[1]}${((o1 << 8) | o2).toString(16)}:${((o3 << 8) | o4).toString(16)}`;
  }
  const halves = addr.split('::');
  if (halves.length > 2) {
    return null;
  }
  const head = halves[0] ? (halves[0] as string).split(':') : [];
  const rest = halves.length === 2 && halves[1] ? (halves[1] as string).split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) {
    return null;
  }
  const parts = halves.length === 1 ? head : [...head, ...Array(missing).fill('0'), ...rest];
  const nums = parts.map((p) => Number.parseInt(p, 16));
  return nums.length === 8 && nums.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff)
    ? nums
    : null;
}

/** The IPv4 address embedded in an IPv6 address by a well-known transition form, else null. */
function embeddedIpv4(h: number[]): string | null {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, a = 0, b = 0] = h;
  const v4 = (x: number, y: number) => `${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`;
  const zeros = (...xs: number[]) => xs.every((n) => n === 0);
  // ::ffff:a.b.c.d (IPv4-mapped).
  if (zeros(h0, h1, h2, h3, h4) && h5 === 0xffff) {
    return v4(a, b);
  }
  // ::ffff:0:a.b.c.d (SIIT / stateless translation).
  if (zeros(h0, h1, h2, h3, h5) && h4 === 0xffff) {
    return v4(a, b);
  }
  // 64:ff9b::a.b.c.d (NAT64 well-known prefix, RFC 6052).
  if (h0 === 0x64 && h1 === 0xff9b && zeros(h2, h3, h4, h5)) {
    return v4(a, b);
  }
  // ::a.b.c.d (deprecated IPv4-compatible). `::` and `::1` are not embedded addresses.
  if (zeros(h0, h1, h2, h3, h4, h5) && a * 65536 + b > 1) {
    return v4(a, b);
  }
  // 2001:0:server:flags:port:client (Teredo, RFC 4380): the client IPv4 is the bitwise
  // complement of the last 32 bits. Every Teredo client of one server shares a /64, so
  // keying by /64 would merge them.
  if (h0 === 0x2001 && h1 === 0) {
    return v4(~a & 0xffff, ~b & 0xffff);
  }
  return null;
}

/**
 * Collapse an IP to the unit a per-IP limit applies to: IPv4 as is, IPv6 forms that
 * embed an IPv4 address (mapped `::ffff:`, SIIT `::ffff:0:`, NAT64 `64:ff9b::/96`,
 * compatible `::a.b.c.d`, Teredo) as that IPv4 address, other IPv6 as its /64
 * (`2001:db8:1:2::/64`). A /64 is what one subscriber or host normally owns, so each gets
 * its own normal budget. The embedded forms must not fall through to the /64: a NAT64
 * ingress would otherwise put every IPv4 client of the internet into one bucket.
 *
 * Anything `isIP` rejects keys to `UNKNOWN_IP`, the one shared bucket. That is deliberate
 * and fail-closed: a caller cannot mint rate-limit keys out of arbitrary strings, and
 * `clientIp` never produces such input (it validates first), so reaching this branch means
 * a bug upstream that a shared, eventually exhausted bucket makes visible rather than
 * hides.
 *
 * A /64 key alone is not enough: a site owns a /48 (65 536 /64s) and could rotate
 * /64s for fresh budgets. `apps/mcp` therefore pairs a /64 key with its enclosing
 * /48 as a second, larger bucket; see `consumeIp` there.
 */
export function ipRateKey(ip: string): string {
  if (isIP(ip) === 4) {
    return ip;
  }
  const h = isIP(ip) === 6 ? expandIpv6(ip) : null;
  if (!h) {
    return UNKNOWN_IP;
  }
  const embedded = embeddedIpv4(h);
  if (embedded) {
    return embedded;
  }
  return `${h
    .slice(0, 4)
    .map((n) => n.toString(16))
    .join(':')}::/64`;
}
