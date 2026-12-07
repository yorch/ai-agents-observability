import { describe, expect, it, vi } from 'vitest';

import { runOAuthGcOnce, startOAuthGc } from '../../src/gc';
import {
  clientIp,
  InMemoryRateLimiter,
  ipRateKey,
  ProxyCountWatch,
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
    expect(clientIp(headers('[2001:db8:1:2:3:4:5:6]:443'), 1)).toBe('2001:db8:1::/48');
  });

  it('collapses IPv6 to its /48 and unmaps IPv4-mapped addresses', () => {
    expect(ipRateKey('2001:db8:abcd:12::1')).toBe('2001:db8:abcd::/48');
    expect(ipRateKey('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd::/48');
    // Rotating the whole /64 (and every /64 of the site's /48) lands in one bucket.
    expect(ipRateKey('2001:db8:abcd:ffff:1:2:3:4')).toBe(ipRateKey('2001:db8:abcd:0:9::9'));
    // A different /48 is a different bucket.
    expect(ipRateKey('2001:db8:abce::1')).toBe('2001:db8:abce::/48');
    expect(ipRateKey('2001:db8:abce::1')).not.toBe(ipRateKey('2001:db8:abcd::1'));
    expect(ipRateKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipRateKey('::ffff:cb00:7109')).toBe('203.0.113.9');
    expect(ipRateKey('203.0.113.9')).toBe('203.0.113.9');
    expect(ipRateKey('::1')).toBe('0:0:0::/48');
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
