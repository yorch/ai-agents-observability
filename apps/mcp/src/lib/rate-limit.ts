import { isIP } from 'node:net';
import { resolveClientIp } from '@ai-agents-observability/access';

/**
 * In-process token-bucket rate limiter (docs/mcp/DESIGN.md section 1.8).
 *
 * Single replica by design (helm pins replicas: 1), so state is per process. The
 * `RateLimiter` interface lets a Postgres-backed implementation replace this
 * later without touching callers.
 *
 * Two properties matter more than the arithmetic:
 *  - Memory is bounded. Keys are attacker-influenced (IPs, client ids), so the
 *    map has a hard cap; at the cap fully refilled buckets are swept first and
 *    then the least recently used one is evicted. Eviction can only ever give a
 *    key a fresh bucket, never lock anyone out.
 *  - Callers choose keys so one party cannot spend another's budget: per-client
 *    and failure counters are keyed on (client_id, ip), never on a bare
 *    client_id.
 */

export type RateRule = {
  /** Requests allowed per window (also the burst size). */
  limit: number;
  windowMs: number;
};

export type RateDecision = {
  allowed: boolean;
  /** Whole seconds until one more request would be allowed (0 when allowed). */
  retryAfterS: number;
};

export interface RateLimiter {
  /** Spend `cost` tokens if available. */
  consume(key: string, rule: RateRule, cost?: number): RateDecision;
  /** Would a request be allowed right now? Spends nothing. */
  peek(key: string, rule: RateRule): RateDecision;
}

type Bucket = { tokens: number; updatedAt: number; limit: number; windowMs: number };

export type InMemoryRateLimiterOptions = {
  maxKeys?: number;
  now?: () => number;
};

export class InMemoryRateLimiter implements RateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private readonly maxKeys: number;
  private readonly now: () => number;
  private lastSweep = Number.NEGATIVE_INFINITY;

  constructor(opts: InMemoryRateLimiterOptions = {}) {
    this.maxKeys = opts.maxKeys ?? 20_000;
    this.now = opts.now ?? Date.now;
  }

  /** Number of live buckets (tests and metrics). */
  get size(): number {
    return this.buckets.size;
  }

  peek(key: string, rule: RateRule): RateDecision {
    const bucket = this.buckets.get(key);
    const tokens = bucket ? refilled(bucket, rule, this.now()) : rule.limit;
    return decide(tokens, 1, rule);
  }

  consume(key: string, rule: RateRule, cost = 1): RateDecision {
    const now = this.now();
    let bucket = this.buckets.get(key);
    if (bucket) {
      // Re-insert so Map order is least-recently-used first.
      this.buckets.delete(key);
      bucket.tokens = refilled(bucket, rule, now);
      bucket.limit = rule.limit;
      bucket.windowMs = rule.windowMs;
      bucket.updatedAt = now;
    } else {
      this.makeRoom(now);
      bucket = { limit: rule.limit, tokens: rule.limit, updatedAt: now, windowMs: rule.windowMs };
    }
    this.buckets.set(key, bucket);
    const decision = decide(bucket.tokens, cost, rule);
    if (decision.allowed) {
      bucket.tokens -= cost;
    }
    return decision;
  }

  private makeRoom(now: number): void {
    if (this.buckets.size < this.maxKeys) {
      return;
    }
    // Sweeping is O(n); once a second is enough to bound the cost under a flood.
    if (now - this.lastSweep >= 1000) {
      this.lastSweep = now;
      for (const [key, b] of this.buckets) {
        // A bucket that would be full again carries no information.
        if (refilled(b, b, now) >= b.limit) {
          this.buckets.delete(key);
        }
      }
    }
    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next();
      if (oldest.done) {
        break;
      }
      this.buckets.delete(oldest.value);
    }
  }
}

function refilled(bucket: Bucket, rule: RateRule, now: number): number {
  const elapsed = Math.max(0, now - bucket.updatedAt);
  return Math.min(rule.limit, bucket.tokens + (elapsed * rule.limit) / rule.windowMs);
}

function decide(tokens: number, cost: number, rule: RateRule): RateDecision {
  if (tokens >= cost) {
    return { allowed: true, retryAfterS: 0 };
  }
  const msPerToken = rule.windowMs / rule.limit;
  return {
    allowed: false,
    retryAfterS: Math.max(1, Math.ceil(((cost - tokens) * msPerToken) / 1000)),
  };
}

// ── Client IP ───────────────────────────────────────────────────────────────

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
 * /64s for fresh budgets. `ipBudgets` therefore pairs a /64 key with its enclosing
 * /48 as a second, larger bucket; see `consumeIp`.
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

const V6_64_KEY = /^([0-9a-f]{1,4}:[0-9a-f]{1,4}:[0-9a-f]{1,4}):[0-9a-f]{1,4}::\/64$/;

/** The enclosing /48 key of a /64 key from `ipRateKey`; null for IPv4 and anything else. */
export function ipCeilingKey(ipKey: string): string | null {
  const m = V6_64_KEY.exec(ipKey);
  return m ? `${m[1]}::/48` : null;
}

/** Default size of a /48 ceiling relative to the per-/64 limit (config can override). */
export const DEFAULT_IPV6_CEILING_MULTIPLIER = 8;

type IpBudget = { key: string; rule: RateRule };

/**
 * The buckets one request from `ipKey` must fit in: its own (/64 or IPv4) bucket
 * under `rule`, and for IPv6 also the enclosing /48 bucket under `rule.limit *
 * multiplier`. Same window, so both refill on the same clock.
 */
function ipBudgets(prefix: string, ipKey: string, rule: RateRule, multiplier: number): IpBudget[] {
  const budgets: IpBudget[] = [{ key: `${prefix}${ipKey}`, rule }];
  const ceiling = ipCeilingKey(ipKey);
  if (ceiling) {
    const limit = Math.max(rule.limit, Math.ceil(rule.limit * multiplier));
    budgets.push({ key: `${prefix}${ceiling}`, rule: { limit, windowMs: rule.windowMs } });
  }
  return budgets;
}

function firstDenied(limiter: RateLimiter, budgets: IpBudget[]): RateDecision | null {
  let denied: RateDecision | null = null;
  for (const b of budgets) {
    const d = limiter.peek(b.key, b.rule);
    if (!d.allowed && (!denied || d.retryAfterS > denied.retryAfterS)) {
      denied = d;
    }
  }
  return denied;
}

/**
 * Would a request from `ipKey` fit its /64 and /48 budgets? Spends nothing. The
 * decision carries the longer retry-after when both are exhausted.
 */
export function peekIp(
  limiter: RateLimiter,
  prefix: string,
  ipKey: string,
  rule: RateRule,
  multiplier: number,
): RateDecision {
  return (
    firstDenied(limiter, ipBudgets(prefix, ipKey, rule, multiplier)) ?? {
      allowed: true,
      retryAfterS: 0,
    }
  );
}

/**
 * Charge both the per-/64 (or IPv4) bucket and the /48 ceiling, or neither. Either
 * being exhausted denies the request. Checking both BEFORE spending either is what
 * keeps the ceiling honest: a /64 that is over its own budget is refused without
 * touching the /48, so one /64 takes at most its own `limit` per window out of the
 * ceiling (1/multiplier of it). That is all it guarantees: `multiplier` /64s together
 * (a /56 holder owns 256) CAN exhaust the /48 and lock every other /64 of it out until
 * the window refills (an hour for register). The ceiling bounds what a /48 may spend;
 * it does not protect a /48's innocent tenants from a hostile one. An attacker rotating
 * /64s inside one /48 gets a fresh /64 budget each time but is still capped by the ceiling.
 */
export function consumeIp(
  limiter: RateLimiter,
  prefix: string,
  ipKey: string,
  rule: RateRule,
  multiplier: number,
): RateDecision {
  const budgets = ipBudgets(prefix, ipKey, rule, multiplier);
  const denied = firstDenied(limiter, budgets);
  if (denied) {
    return denied;
  }
  for (const b of budgets) {
    limiter.consume(b.key, b.rule);
  }
  return { allowed: true, retryAfterS: 0 };
}

/** Spend both buckets unconditionally (a failure that was admitted by `peekIp`). */
export function chargeIp(
  limiter: RateLimiter,
  prefix: string,
  ipKey: string,
  rule: RateRule,
  multiplier: number,
): void {
  for (const b of ipBudgets(prefix, ipKey, rule, multiplier)) {
    limiter.consume(b.key, b.rule);
  }
}

/**
 * The client address for rate limiting and audit rows, as a rate key (`ipRateKey`).
 * Derivation is the shared `resolveClientIp` (`@ai-agents-observability/access`), the same
 * one web uses: with N trusted proxies the Nth `X-Forwarded-For` entry from the RIGHT,
 * the socket peer for N = 0 or an unusable header, never X-Real-IP. No usable address at
 * all yields `UNKNOWN_IP`.
 */
export function clientIp(
  headers: Headers,
  trustedProxyCount: number,
  peer?: string | undefined,
): string {
  const ip = resolveClientIp(headers, trustedProxyCount, peer);
  return ip ? ipRateKey(ip) : UNKNOWN_IP;
}

// ── Proxy-count misconfiguration warning ────────────────────────────────────

export type ProxyCountCondition = 'xff_shorter_than_proxy_count' | 'xff_present_with_zero_proxies';

const PROXY_WARN_INTERVAL_MS = 15 * 60_000;

/**
 * Operational hint only; it never changes `clientIp`'s answer. When
 * TRUSTED_PROXY_COUNT is > 0 and a request carries fewer X-Forwarded-For entries than
 * that (header missing or short), or it is 0 and the header is present, the configured
 * proxy count probably does not match the deployment. Logs at most once per 15 minutes per
 * condition, with the count and condition only: never an address or header content.
 */
export class ProxyCountWatch {
  private readonly lastWarn = new Map<ProxyCountCondition, number>();

  constructor(private readonly now: () => number = Date.now) {}

  check(
    headers: Headers,
    trustedProxyCount: number,
    warn: (obj: Record<string, unknown>, msg: string) => void,
  ): void {
    const raw = headers.get('x-forwarded-for');
    let condition: ProxyCountCondition | null = null;
    if (trustedProxyCount > 0) {
      const entries = (raw ?? '').split(',').filter((e) => e.trim() !== '').length;
      if (entries < trustedProxyCount) {
        condition = 'xff_shorter_than_proxy_count';
      }
    } else if (raw !== null) {
      condition = 'xff_present_with_zero_proxies';
    }
    if (!condition) {
      return;
    }
    const now = this.now();
    const last = this.lastWarn.get(condition);
    if (last !== undefined && now - last < PROXY_WARN_INTERVAL_MS) {
      return;
    }
    this.lastWarn.set(condition, now);
    warn(
      { condition, trusted_proxy_count: trustedProxyCount },
      'TRUSTED_PROXY_COUNT may be misconfigured: X-Forwarded-For does not match the configured proxy count',
    );
  }
}

export const proxyCountWatch = new ProxyCountWatch();
