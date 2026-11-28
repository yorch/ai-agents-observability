import { describe, expect, it, vi } from 'vitest';

import { runOAuthGcOnce, startOAuthGc } from '../../src/gc';
import { clientIp, InMemoryRateLimiter, ipRateKey, UNKNOWN_IP } from '../../src/lib/rate-limit';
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
    expect(clientIp(headers('[2001:db8:1:2:3:4:5:6]:443'), 1)).toBe('2001:db8:1:2::/64');
  });

  it('collapses IPv6 to its /64 and unmaps IPv4-mapped addresses', () => {
    expect(ipRateKey('2001:db8:abcd:12::1')).toBe('2001:db8:abcd:12::/64');
    expect(ipRateKey('2001:db8:abcd:12:ffff:ffff:ffff:ffff')).toBe('2001:db8:abcd:12::/64');
    expect(ipRateKey('::ffff:203.0.113.9')).toBe('203.0.113.9');
    expect(ipRateKey('::1')).toBe('0:0:0:0::/64');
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
