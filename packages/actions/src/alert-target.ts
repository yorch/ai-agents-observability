/**
 * Alert sink target validation (M11, closes the `addChannel` SSRF finding).
 *
 * The same function runs at write time (web and MCP actions) and again at send
 * time in `apps/ingest/src/lib/notify/*` (DNS rebinding: a name that resolved
 * public when the channel was saved can resolve to 169.254.169.254 later).
 *
 * Policy:
 *   - `webhook`: https only, no userinfo, port 443 only, bounded length, host
 *     must not be an IP in a non-public range, and every address the host
 *     resolves to must be public.
 *   - `slack_webhook`: additionally pinned to https://hooks.slack.com/services/...
 *   - `email`: syntactic validation of a single address (no resolution).
 *
 * Dev override: `allowInsecureDev: true` (a caller-supplied option, never read
 * from the environment here) permits http, any port, and private/loopback
 * addresses so a developer can point a channel at a local receiver. Credentials
 * in the URL stay rejected, and the Slack host pin stays in force. Production
 * callers must not set it; `loadConfig()` is where an operator flag belongs.
 */
import { lookup } from 'node:dns/promises';

export type AlertTargetType = 'webhook' | 'slack_webhook' | 'email';

export const MAX_ALERT_TARGET_LENGTH = 2048;
const MAX_EMAIL_LENGTH = 254;
const SLACK_HOST = 'hooks.slack.com';

export type AlertTargetResult =
  | { ok: true /** normalized value to store */; value: string; addresses: string[] }
  | {
      ok: false;
      /** Safe to show to the caller: never contains resolved addresses. */
      reason: string;
      /** Operator-only detail (resolved internal addresses). Log it; never return it to a user. */
      detail?: string;
    };

export type AlertTargetOptions = {
  /** Resolve a hostname to ALL of its A/AAAA addresses. Injectable for tests. */
  resolve?: (hostname: string) => Promise<string[]>;
  /** Documented dev override: allow http, any port, and non-public addresses. */
  allowInsecureDev?: boolean;
};

export async function defaultResolve(hostname: string): Promise<string[]> {
  const rows = await lookup(hostname, { all: true, verbatim: true });
  return rows.map((r) => r.address);
}

// ---------------------------------------------------------------------------
// IP classification
// ---------------------------------------------------------------------------

function parseIPv4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) {
    return null;
  }
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : null;
}

/** Parse an IPv6 literal (no brackets) into 8 16-bit groups, or null. */
function parseIPv6(input: string): number[] | null {
  let s = input.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) {
    s = s.slice(0, zone);
  }
  if (!/^[0-9a-f:.]+$/.test(s) || !s.includes(':')) {
    return null;
  }
  // Embedded dotted quad in the last 32 bits.
  let tailGroups: number[] = [];
  const lastColon = s.lastIndexOf(':');
  const tail = s.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseIPv4(tail);
    if (!v4) {
      return null;
    }
    tailGroups = [
      ((v4[0] as number) << 8) | (v4[1] as number),
      ((v4[2] as number) << 8) | (v4[3] as number),
    ];
    s = `${s.slice(0, lastColon + 1)}0:0`;
  }
  const halves = s.split('::');
  if (halves.length > 2) {
    return null;
  }
  const toGroups = (h: string): number[] | null => {
    if (h === '') {
      return [];
    }
    const out: number[] = [];
    for (const g of h.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) {
        return null;
      }
      out.push(Number.parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] as string);
  if (!head) {
    return null;
  }
  let groups: number[];
  if (halves.length === 2) {
    const rest = toGroups(halves[1] as string);
    if (!rest) {
      return null;
    }
    const fill = 8 - head.length - rest.length;
    if (fill < 1) {
      return null;
    }
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) {
    return null;
  }
  if (tailGroups.length === 2) {
    groups[6] = tailGroups[0] as number;
    groups[7] = tailGroups[1] as number;
  }
  return groups;
}

function ipv4Reason(o: number[]): string | null {
  const [a, b, c] = o as [number, number, number, number];
  if (a === 0) {
    return 'unspecified/"this network" address';
  }
  if (a === 10) {
    return 'private (RFC 1918) address';
  }
  if (a === 100 && b >= 64 && b <= 127) {
    return 'carrier-grade NAT (100.64.0.0/10) address';
  }
  if (a === 127) {
    return 'loopback address';
  }
  if (a === 169 && b === 254) {
    return 'link-local/cloud-metadata (169.254.0.0/16) address';
  }
  if (a === 172 && b >= 16 && b <= 31) {
    return 'private (RFC 1918) address';
  }
  if (a === 192 && b === 0 && c === 0) {
    return 'IETF protocol assignment (192.0.0.0/24) address';
  }
  if (a === 192 && b === 0 && c === 2) {
    return 'documentation (TEST-NET-1) address';
  }
  if (a === 192 && b === 88 && c === 99) {
    return 'deprecated 6to4 relay anycast address';
  }
  if (a === 192 && b === 168) {
    return 'private (RFC 1918) address';
  }
  if (a === 198 && (b === 18 || b === 19)) {
    return 'benchmarking (198.18.0.0/15) address';
  }
  if (a === 198 && b === 51 && c === 100) {
    return 'documentation (TEST-NET-2) address';
  }
  if (a === 203 && b === 0 && c === 113) {
    return 'documentation (TEST-NET-3) address';
  }
  if (a >= 224) {
    return 'multicast/reserved/broadcast address';
  }
  return null;
}

function embeddedV4(hi: number, lo: number): number[] {
  return [hi >> 8, hi & 0xff, lo >> 8, lo & 0xff];
}

function ipv6Reason(g: number[]): string | null {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [
    number,
    number,
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const firstFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (firstFiveZero && g5 === 0 && g6 === 0 && g7 === 0) {
    return 'unspecified address';
  }
  if (firstFiveZero && g5 === 0 && g6 === 0 && g7 === 1) {
    return 'loopback address';
  }
  // IPv4-mapped (::ffff:a.b.c.d) and deprecated IPv4-compatible (::a.b.c.d).
  if (firstFiveZero && (g5 === 0xffff || g5 === 0)) {
    return (
      ipv4Reason(embeddedV4(g6, g7)) ?? (g5 === 0 ? 'deprecated IPv4-compatible address' : null)
    );
  }
  // IPv4-translated (::ffff:0:a.b.c.d)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return ipv4Reason(embeddedV4(g6, g7)) ?? 'IPv4-translated address';
  }
  // NAT64 well-known prefix 64:ff9b::/96 -> judge the embedded IPv4.
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return ipv4Reason(embeddedV4(g6, g7));
  }
  if (g0 === 0x64 && g1 === 0xff9b && g2 === 1) {
    return 'local-use NAT64 address';
  }
  // Only global unicast 2000::/3 is acceptable from here on.
  if (g0 < 0x2000 || g0 > 0x3fff) {
    if ((g0 & 0xfe00) === 0xfc00) {
      return 'unique-local (fc00::/7) address';
    }
    if ((g0 & 0xffc0) === 0xfe80) {
      return 'link-local (fe80::/10) address';
    }
    if ((g0 & 0xffc0) === 0xfec0) {
      return 'deprecated site-local address';
    }
    if ((g0 & 0xff00) === 0xff00) {
      return 'multicast address';
    }
    return 'non-global-unicast address';
  }
  if (g0 === 0x2002) {
    return ipv4Reason(embeddedV4(g1, g2)) ?? null; // 6to4: judge embedded IPv4
  }
  if (g0 === 0x2001 && g1 === 0) {
    return 'Teredo address';
  }
  if (g0 === 0x2001 && g1 === 0x0db8) {
    return 'documentation (2001:db8::/32) address';
  }
  if (g0 === 0x2001 && g1 >= 0x0010 && g1 <= 0x002f) {
    return 'ORCHID/benchmarking range address';
  }
  return null;
}

/**
 * Why `ip` must not be contacted, or null when it is a public unicast address.
 * Returns a reason for anything that is not a parseable IP, too: callers
 * resolving hostnames must treat garbage as unsafe.
 */
export function disallowedAddressReason(ip: string): string | null {
  const bare = ip.startsWith('[') && ip.endsWith(']') ? ip.slice(1, -1) : ip;
  const v4 = parseIPv4(bare);
  if (v4) {
    return ipv4Reason(v4);
  }
  const v6 = parseIPv6(bare);
  if (v6) {
    return ipv6Reason(v6);
  }
  return 'not a valid IP address';
}

// ---------------------------------------------------------------------------
// Hostname checks
// ---------------------------------------------------------------------------

const INTERNAL_SUFFIXES = [
  '.localhost',
  '.local',
  '.internal',
  '.localdomain',
  '.lan',
  '.home.arpa',
];

function internalNameReason(host: string): string | null {
  if (host === 'localhost' || INTERNAL_SUFFIXES.some((s) => host.endsWith(s))) {
    return 'internal hostname';
  }
  return null;
}

// ---------------------------------------------------------------------------
// Validators
// ---------------------------------------------------------------------------

const fail = (reason: string, detail?: string): AlertTargetResult =>
  detail === undefined ? { ok: false, reason } : { detail, ok: false, reason };

function validateEmail(value: string): AlertTargetResult {
  if (value.length > MAX_EMAIL_LENGTH) {
    return fail('email address is too long');
  }
  // One plain address: no display name, list separators, whitespace or control chars.
  if (
    !/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/.test(
      value,
    )
  ) {
    return fail('not a valid single email address');
  }
  if (value.includes('..') || value.startsWith('.') || value.split('@')[0]?.endsWith('.')) {
    return fail('not a valid single email address');
  }
  return { addresses: [], ok: true, value };
}

export async function validateAlertTarget(
  type: AlertTargetType,
  value: string,
  opts: AlertTargetOptions = {},
): Promise<AlertTargetResult> {
  if (typeof value !== 'string') {
    return fail('target must be a string');
  }
  const raw = value.trim();
  if (raw.length === 0) {
    return fail('target is empty');
  }
  if (raw.length > MAX_ALERT_TARGET_LENGTH) {
    return fail(`target exceeds ${MAX_ALERT_TARGET_LENGTH} characters`);
  }
  if (type === 'email') {
    return validateEmail(raw);
  }
  if (type !== 'webhook' && type !== 'slack_webhook') {
    return fail('unknown alert target type');
  }
  if ([...raw].some((ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f || ch === '\\')) {
    return fail('URL contains whitespace, control characters or backslashes');
  }

  const dev = opts.allowInsecureDev === true;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return fail('not a valid URL');
  }
  if (url.protocol !== 'https:' && !(dev && url.protocol === 'http:')) {
    return fail('only https URLs are allowed');
  }
  if (url.username !== '' || url.password !== '') {
    return fail('credentials in the URL are not allowed');
  }
  if (url.hash !== '') {
    return fail('URL fragments are not allowed');
  }
  const defaultPort = url.protocol === 'https:' ? '443' : '80';
  const port = url.port === '' ? defaultPort : url.port;
  if (!dev && port !== '443') {
    return fail('only the standard https port (443) is allowed');
  }

  // WHATWG parsing has already canonicalised decimal/octal/hex IPv4 spellings
  // (2130706433, 0177.0.0.1, 0x7f.1 -> 127.0.0.1) and IPv6 forms.
  let host = url.hostname.toLowerCase();
  if (host.endsWith('.')) {
    host = host.slice(0, -1);
  }
  if (host === '') {
    return fail('URL has no host');
  }

  if (type === 'slack_webhook') {
    if (host !== SLACK_HOST) {
      return fail(`Slack webhooks must use ${SLACK_HOST}`);
    }
    if (!url.pathname.startsWith('/services/') || url.pathname.length <= '/services/'.length) {
      return fail('Slack webhook path must start with /services/');
    }
  }

  const isV6 = host.startsWith('[');
  const isIp = isV6 || parseIPv4(host) !== null;
  const normalized = url.toString();

  if (isIp) {
    const reason = dev ? null : disallowedAddressReason(host);
    if (reason) {
      return fail(`target address is not allowed: ${reason}`);
    }
    return { addresses: [host], ok: true, value: normalized };
  }

  // A "domain" that is all digits/dots/hex is some IP spelling the parser did
  // not canonicalise; never hand it to a resolver.
  if (/^[0-9a-fx.]+$/.test(host) && /\d/.test(host)) {
    return fail('ambiguous numeric host');
  }
  const internal = internalNameReason(host);
  if (internal && !dev) {
    return fail(`target host is not allowed: ${internal}`);
  }

  let addresses: string[];
  try {
    addresses = await (opts.resolve ?? defaultResolve)(host);
  } catch {
    return fail('target host did not resolve');
  }
  if (addresses.length === 0) {
    return fail('target host did not resolve');
  }
  if (!dev) {
    for (const addr of addresses) {
      const reason = disallowedAddressReason(addr);
      if (reason) {
        // F5: do not echo the resolved address (an internal-DNS oracle); detail is for logs only.
        return fail(
          'target host is not allowed',
          `resolves to a disallowed address (${addr}): ${reason}`,
        );
      }
    }
  }
  return { addresses, ok: true, value: normalized };
}
