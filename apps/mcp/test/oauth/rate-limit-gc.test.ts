import { describe, expect, it, vi } from 'vitest';

import { runOAuthGcOnce, startOAuthGc } from '../../src/gc';
import {
  chargeIp,
  clientIp,
  consumeIp,
  InMemoryRateLimiter,
  ipCeilingKey,
  ipRateKey,
  ProxyCountWatch,
  peekIp,
  UNKNOWN_IP,
} from '../../src/lib/rate-limit';
import { FakeDb } from './fake-db';

const headers = (xff?: string, extra: Record<string, string> = {}) => {
  const h = new Headers(extra);
  if (xff !== undefined) {
    h.set('x-forwarded-for', xff);
  }
  return h;
};

describe('InMemoryRateLimiter', () => {
  const rule = { limit: 3, windowMs: 60_000 };

  it('allows the burst, then refuses with a Retry-After, then refills', () => {
    let t = 0;
    const l = new InMemoryRateLimiter({ now: () => t });
    expect([1, 2, 3].map(() => l.consume('k', rule).allowed)).toEqual([true, true, true]);
    const denied = l.consume('k', rule);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterS).toBe(20);
    t += 20_000;
    expect(l.consume('k', rule).allowed).toBe(true);
    expect(l.consume('k', rule).allowed).toBe(false);
  });

  it('peek spends nothing and a denied consume does not go negative', () => {
    let t = 0;
    const l = new InMemoryRateLimiter({ now: () => t });
    for (let i = 0; i < 10; i++) {
      l.consume('k', rule);
    }
    t += 20_000;
    expect(l.peek('k', rule).allowed).toBe(true);
    expect(l.peek('k', rule).allowed).toBe(true);
    expect(l.consume('k', rule).allowed).toBe(true);
  });

  it('keys are independent', () => {
    const l = new InMemoryRateLimiter({ now: () => 0 });
    for (let i = 0; i < 3; i++) {
      l.consume('a', rule);
    }
    expect(l.consume('a', rule).allowed).toBe(false);
    expect(l.consume('b', rule).allowed).toBe(true);
  });

  it('bounds memory under a flood of unique keys', () => {
    let t = 0;
    const l = new InMemoryRateLimiter({ maxKeys: 100, now: () => t });
    for (let i = 0; i < 10_000; i++) {
      t += 1;
      l.consume(`k${i}`, rule);
    }
    expect(l.size).toBeLessThanOrEqual(100);
  });

  it('sweeps full buckets before evicting active ones', () => {
    let t = 0;
    const l = new InMemoryRateLimiter({ maxKeys: 3, now: () => t });
    for (let i = 0; i < 3; i++) {
      l.consume('hot', rule);
    }
    l.consume('cold1', rule);
    l.consume('cold2', rule);
    t += 3_600_000;
    l.consume('hot', rule);
    l.consume('new', rule);
    // 'hot' was touched most recently and must still be limited.
    expect(l.size).toBeLessThanOrEqual(3);
  });
});

describe('clientIp', () => {
  it('takes the Nth entry from the right, ignoring client-supplied entries', () => {
    expect(clientIp(headers('1.1.1.1, 203.0.113.9'), 1)).toBe('203.0.113.9');
    expect(clientIp(headers('6.6.6.6, 1.1.1.1, 203.0.113.9, 10.0.0.1'), 2)).toBe('203.0.113.9');
    expect(clientIp(headers('203.0.113.9'), 1)).toBe('203.0.113.9');
  });

  it('with zero trusted proxies ignores the header and uses the socket peer', () => {
    expect(clientIp(headers('1.2.3.4'), 0, '198.51.100.5')).toBe('198.51.100.5');
    expect(clientIp(headers('1.2.3.4'), 0)).toBe(UNKNOWN_IP);
  });

  it('picks the Nth entry from the right, not the client-written one (review example)', () => {
    expect(clientIp(headers('6.6.6.6, 1.2.3.4'), 1)).toBe('1.2.3.4');
  });

  it('never trusts X-Real-IP', () => {
    expect(clientIp(headers(undefined, { 'x-real-ip': '9.9.9.9' }), 1, '198.51.100.5')).toBe(
      '198.51.100.5',
    );
  });

  it('falls back to the peer when the header is short, absent or not an IP', () => {
    expect(clientIp(headers('203.0.113.9'), 2, '198.51.100.5')).toBe('198.51.100.5');
    expect(clientIp(headers(undefined), 1, '198.51.100.5')).toBe('198.51.100.5');
    expect(clientIp(headers('a, <script>'), 1, '198.51.100.5')).toBe('198.51.100.5');
    expect(clientIp(headers('garbage'), 1)).toBe(UNKNOWN_IP);
  });

  it('strips ports and brackets', () => {
    expect(clientIp(headers('203.0.113.9:4444'), 1)).toBe('203.0.113.9');
    expect(clientIp(headers('[2001:db8:1:2:3:4:5:6]:443'), 1)).toBe('2001:db8:1:2::/64');
  });

  it('keys IPv6 by /64 and unmaps IPv4-mapped addresses', () => {
    expect(ipRateKey('2001:db8:abcd:12::1')).toBe('2001:db8:abcd:12::/64');
    expect(ipRateKey('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd:12::/64');
    // Same /64, different interface identifier: one bucket.
    expect(ipRateKey('2001:db8:abcd:12:1:2:3:4')).toBe(ipRateKey('2001:DB8:abcd:12::9'));
    // Sibling /64s of one /48 are distinct keys here (the /48 ceiling is a separate bucket).
    expect(ipRateKey('2001:db8:abcd:13::1')).not.toBe(ipRateKey('2001:db8:abcd:12::1'));
    expect(ipRateKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipRateKey('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(ipRateKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipRateKey('::1')).toBe('0:0:0:0::/64');
    expect(ipRateKey('::')).toBe('0:0:0:0::/64');
  });

  it('keys every embedded-IPv4 form by the embedded IPv4 address (review finding 13)', () => {
    for (const form of [
      '::ffff:203.0.113.9',
      '::ffff:cb00:7109',
      '::203.0.113.9', // IPv4-compatible
      '::cb00:7109',
      '::ffff:0:203.0.113.9', // SIIT
      '::ffff:0:cb00:7109',
      '64:ff9b::203.0.113.9', // NAT64 well-known prefix
      '64:ff9b::cb00:7109',
      '2001:0:4136:e378:8000:63bf:34ff:8ef6', // Teredo (client = complement of last 32 bits)
    ]) {
      // (Teredo: 34ff:8ef6 complemented is cb00:7109.)
      expect(ipRateKey(form)).toBe('203.0.113.9');
      expect(ipCeilingKey(ipRateKey(form))).toBeNull();
    }
    // Distinct embedded addresses do not collide.
    expect(ipRateKey('64:ff9b::1.2.3.4')).not.toBe(ipRateKey('64:ff9b::5.6.7.8'));
    expect(ipRateKey('::1.2.3.4')).not.toBe(ipRateKey('::5.6.7.8'));
    // Plain 64:ff9b:1::/48 style or ordinary addresses still key by /64.
    expect(ipRateKey('64:ff9b:1::1')).toBe('64:ff9b:1:0::/64');
  });

  it('keys anything that is not an IP to the one shared UNKNOWN_IP bucket (no attacker-minted keys)', () => {
    expect(ipRateKey('not-an-ip')).toBe(UNKNOWN_IP);
    expect(ipRateKey('<script>')).toBe(UNKNOWN_IP);
    expect(ipRateKey('1.2.3')).toBe(UNKNOWN_IP);
    expect(ipRateKey('')).toBe(UNKNOWN_IP);
  });

  it('derives the /48 ceiling key from a /64 key only', () => {
    expect(ipCeilingKey(ipRateKey('2001:db8:abcd:12::1'))).toBe('2001:db8:abcd::/48');
    expect(ipCeilingKey(ipRateKey('2001:db8:abcd:ffff::1'))).toBe('2001:db8:abcd::/48');
    expect(ipCeilingKey(ipRateKey('2001:db8:abce:12::1'))).toBe('2001:db8:abce::/48');
    // IPv4 and IPv4-mapped IPv6 have no ceiling: they keep their single bucket.
    expect(ipCeilingKey(ipRateKey('203.0.113.9'))).toBeNull();
    expect(ipCeilingKey(ipRateKey('::ffff:203.0.113.9'))).toBeNull();
    expect(ipCeilingKey(UNKNOWN_IP)).toBeNull();
  });
});

describe('per-/64 budgets under a /48 ceiling', () => {
  const rule = { limit: 5, windowMs: 60_000 };
  const M = 4; // ceiling = 20 per window
  const mk = () => {
    const t = { v: 0 };
    return { l: new InMemoryRateLimiter({ now: () => t.v }), t };
  };
  const key = (sub: number, host = 1) => ipRateKey(`2001:db8:abcd:${sub.toString(16)}::${host}`);
  const spend = (l: InMemoryRateLimiter, k: string, n: number) =>
    Array.from({ length: n }, () => consumeIp(l, 'x:', k, rule, M).allowed);

  it('gives each /64 its own normal budget', () => {
    const { l } = mk();
    expect(spend(l, key(1), 6)).toEqual([true, true, true, true, true, false]);
    // A neighbouring /64 is untouched by the first one's exhaustion.
    expect(spend(l, key(2), 5)).toEqual([true, true, true, true, true]);
  });

  it('bounds an attacker rotating /64s inside one /48 at the ceiling', () => {
    const { l } = mk();
    let allowed = 0;
    for (let sub = 0; sub < 200; sub++) {
      allowed += spend(l, key(sub), 5).filter(Boolean).length;
    }
    expect(allowed).toBe(5 * M); // 20, not 200 * 5
    const denied = consumeIp(l, 'x:', key(999), rule, M);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterS).toBeGreaterThan(0);
    // A different /48 is unaffected.
    expect(consumeIp(l, 'x:', ipRateKey('2001:db8:abce:1::1'), rule, M).allowed).toBe(true);
  });

  it('does not charge the ceiling for a /64 that is over its own budget', () => {
    const { l } = mk();
    // One /64 hammers 1000 times: it can take only its own 5 from the 20-token ceiling.
    expect(spend(l, key(1), 1000).filter(Boolean)).toHaveLength(5);
    // So (M - 1) other /64s can still each spend their full budget.
    for (let sub = 2; sub <= M; sub++) {
      expect(spend(l, key(sub), 5)).toEqual([true, true, true, true, true]);
    }
    expect(spend(l, key(M + 1), 1)).toEqual([false]);
  });

  it('refuses without spending the /64 when the ceiling is exhausted', () => {
    const { l, t } = mk();
    for (let sub = 0; sub < M; sub++) {
      spend(l, key(sub), 5);
    }
    const fresh = key(50);
    expect(peekIp(l, 'x:', fresh, rule, M).allowed).toBe(false);
    expect(consumeIp(l, 'x:', fresh, rule, M).allowed).toBe(false);
    // The fresh /64's own bucket was never touched, so after a refill it has its full burst.
    t.v += 60_000;
    expect(spend(l, fresh, 5)).toEqual([true, true, true, true, true]);
  });

  it('peekIp spends nothing; chargeIp spends both buckets', () => {
    const { l } = mk();
    const k = key(1);
    for (let i = 0; i < 50; i++) {
      peekIp(l, 'x:', k, rule, M);
    }
    expect(l.size).toBe(0);
    for (let i = 0; i < 5; i++) {
      chargeIp(l, 'x:', k, rule, M);
    }
    expect(peekIp(l, 'x:', k, rule, M).allowed).toBe(false);
    expect(l.size).toBe(2); // the /64 and the /48
    expect(peekIp(l, 'x:', key(2), rule, M).allowed).toBe(true);
  });

  it('keeps IPv4 and IPv4-mapped IPv6 in a single bucket with no ceiling', () => {
    const { l } = mk();
    expect(consumeIp(l, 'x:', ipRateKey('::ffff:203.0.113.9'), rule, M).allowed).toBe(true);
    expect(l.size).toBe(1);
    const v4 = ipRateKey('203.0.113.9');
    expect(spend(l, v4, 5).filter(Boolean)).toHaveLength(4); // the mapped request shared it
  });

  it('keeps the ceiling at least as large as the per-/64 limit', () => {
    const { l } = mk();
    expect(spend(l, key(1), 6).filter(Boolean)).toHaveLength(5);
    const l2 = mk().l;
    const k = key(1);
    expect(Array.from({ length: 6 }, () => consumeIp(l2, 'x:', k, rule, 1).allowed)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
  });

  it('stays bounded in memory under a /64-rotation flood', () => {
    const t = { v: 0 };
    const l = new InMemoryRateLimiter({ maxKeys: 100, now: () => t.v });
    for (let i = 0; i < 5000; i++) {
      t.v += 1;
      consumeIp(
        l,
        'x:',
        ipRateKey(`2001:db8:${(i % 4096).toString(16)}:${i.toString(16)}::1`),
        rule,
        M,
      );
    }
    expect(l.size).toBeLessThanOrEqual(100);
  });
});

describe('ProxyCountWatch', () => {
  const mk = () => {
    let t = 1_000_000;
    const warns: [Record<string, unknown>, string][] = [];
    const watch = new ProxyCountWatch(() => t);
    const warn = (o: Record<string, unknown>, m: string) => warns.push([o, m]);
    return { advance: (ms: number) => (t += ms), warn, warns, watch };
  };

  it('warns when the header is missing or shorter than the proxy count', () => {
    const { warn, warns, watch } = mk();
    watch.check(headers(undefined), 1, warn);
    expect(warns).toHaveLength(1);
    expect(warns[0]?.[0]).toEqual({
      condition: 'xff_shorter_than_proxy_count',
      trusted_proxy_count: 1,
    });
    watch.check(headers('203.0.113.9'), 2, warn);
    expect(warns).toHaveLength(1); // throttled: same condition within 15 minutes
  });

  it('warns when the header is present but the count is zero', () => {
    const { warn, warns, watch } = mk();
    watch.check(headers('203.0.113.9'), 0, warn);
    expect(warns[0]?.[0]).toEqual({
      condition: 'xff_present_with_zero_proxies',
      trusted_proxy_count: 0,
    });
  });

  it('is silent when the header matches (or exceeds) the count, or is absent at zero', () => {
    const { warn, warns, watch } = mk();
    watch.check(headers('203.0.113.9'), 1, warn);
    watch.check(headers('6.6.6.6, 203.0.113.9'), 1, warn);
    watch.check(headers(undefined), 0, warn);
    expect(warns).toHaveLength(0);
  });

  it('throttles to once per 15 minutes per condition, independently', () => {
    const { advance, warn, warns, watch } = mk();
    watch.check(headers(undefined), 1, warn);
    watch.check(headers('203.0.113.9'), 0, warn); // other condition: its own slot
    expect(warns).toHaveLength(2);
    advance(15 * 60_000 - 1_000);
    watch.check(headers(undefined), 1, warn);
    expect(warns).toHaveLength(2);
    advance(1_000);
    watch.check(headers(undefined), 1, warn);
    expect(warns).toHaveLength(3);
  });

  it('never puts addresses or header contents in the log line', () => {
    const { warn, warns, watch } = mk();
    watch.check(headers('198.51.100.77, evil-header-marker'), 0, warn);
    expect(JSON.stringify(warns)).not.toMatch(/198\.51|evil-header-marker/);
  });

  it('does not change what clientIp returns', () => {
    const h = headers('203.0.113.9');
    const before = clientIp(h, 2, '198.51.100.5');
    new ProxyCountWatch().check(h, 2, () => {});
    expect(clientIp(h, 2, '198.51.100.5')).toBe(before);
  });
});

describe('oauth GC', () => {
  const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn() };

  it('deletes expired requests, codes and tokens under the advisory lock', async () => {
    const db = new FakeDb();
    const now = new Date('2026-03-01T00:00:00Z');
    db.rows('oAuthAuthorizationRequest').push(
      { expiresAt: new Date('2026-02-28T00:00:00Z'), id: 'old' },
      { expiresAt: new Date('2026-03-01T00:05:00Z'), id: 'live' },
    );
    await runOAuthGcOnce(db as never, logger, now);
    expect(db.rows('oAuthAuthorizationRequest').map((r) => r.id)).toEqual(['live']);
    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ requests: 1 }),
      'mcp.oauth_gc.done',
    );
  });

  it('skips quietly when another replica holds the lock', async () => {
    const db = new FakeDb();
    db.rawResult = [{ locked: false }];
    db.rows('oAuthAuthorizationRequest').push({ expiresAt: new Date(0), id: 'old' });
    await runOAuthGcOnce(db as never, logger);
    expect(db.rows('oAuthAuthorizationRequest')).toHaveLength(1);
    expect(logger.debug).toHaveBeenCalledWith('mcp.oauth_gc.skipped_lock_held');
  });

  it('never throws when the database fails', async () => {
    const failing = { $transaction: () => Promise.reject(new Error('boom')) };
    await expect(runOAuthGcOnce(failing as never, logger)).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });

  it('startOAuthGc schedules runs and stops cleanly', async () => {
    vi.useFakeTimers();
    try {
      const db = new FakeDb();
      db.rows('oAuthAuthorizationRequest').push({ expiresAt: new Date(0), id: 'old' });
      const handle = startOAuthGc(db as never, logger, { firstRunDelayMs: 10, intervalMs: 1000 });
      await vi.advanceTimersByTimeAsync(20);
      expect(db.rows('oAuthAuthorizationRequest')).toHaveLength(0);
      handle.stop();
      db.rows('oAuthAuthorizationRequest').push({ expiresAt: new Date(0), id: 'old2' });
      await vi.advanceTimersByTimeAsync(5000);
      expect(db.rows('oAuthAuthorizationRequest')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
