import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  ensureVisibilityPolicy: vi.fn(),
  issueWebSession: vi.fn(),
  requestId: '917ae065-bc20-4c85-8fe1-028bcb440839',
  setAuthCookies: vi.fn(),
  userFindMany: vi.fn(),
  userUpdate: vi.fn(),
  verifyPassword: vi.fn(),
}));

vi.mock('@ai-agents-observability/auth', () => ({
  hashPassword: vi.fn(async () => 'dummy-hash'),
  issueWebSession: mocks.issueWebSession,
  verifyPassword: mocks.verifyPassword,
}));

vi.mock('next/headers', () => ({
  cookies: vi.fn(async () => ({ set: vi.fn() })),
}));

vi.mock('@/lib/api-logging', () => ({
  jsonError: (error: string, status: number) =>
    Response.json({ error, request_id: mocks.requestId }, { status }),
  withRouteLogging: (_route: string, handler: (...args: never[]) => Promise<Response>) => handler,
}));

vi.mock('@/lib/ensure-visibility-policy', () => ({
  ensureVisibilityPolicy: mocks.ensureVisibilityPolicy,
}));

vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

vi.mock('@/lib/prisma', () => ({
  getPrisma: () => ({
    user: {
      findMany: mocks.userFindMany,
      update: mocks.userUpdate,
    },
  }),
}));

vi.mock('@/lib/request-context', () => ({
  getRequestId: () => mocks.requestId,
}));

vi.mock('@/lib/request-meta', () => ({
  clientIp: (headers: Headers) => headers.get('x-forwarded-for'),
}));

vi.mock('@/lib/session-cookie', () => ({
  sanitizeNext: (value: string | null) =>
    value?.startsWith('/') && !value.startsWith('//') ? value : null,
  setAuthCookies: mocks.setAuthCookies,
}));

// ── Helpers ───────────────────────────────────────────────────────────────────

const EMAIL = 'user@example.com';
const PASSWORD = 'correct-horse-battery-staple';

function makeRequest(ip: string, email: string = EMAIL, password: string = PASSWORD): Request {
  const headers = new Headers({
    'content-type': 'application/json',
    'sec-fetch-site': 'same-origin',
  });
  if (ip) {
    headers.set('x-forwarded-for', ip);
  }
  return new Request('http://localhost/api/auth/password', {
    body: JSON.stringify({ email, password }),
    headers,
    method: 'POST',
  });
}

const VALID_USER = {
  createdAt: new Date(),
  deactivatedAt: null,
  displayName: 'Test User',
  email: EMAIL,
  githubId: null,
  githubLogin: 'testuser',
  id: 'u-1',
  lastSeenAt: null,
  passwordHash: 'hashed',
  primaryTeamId: null,
};

beforeEach(async () => {
  vi.clearAllMocks();
  vi.resetModules();
  process.env.DATABASE_URL = 'postgresql://test:test@x:5432/x';

  // Clear the rate limiter's in-memory state between tests.
  const { __clearAll } = await import('@/lib/login-rate-limit');
  __clearAll();

  // Default mocks: valid user, password verifies, token issuance succeeds.
  mocks.userFindMany.mockImplementation(async ({ where }) => [
    { ...VALID_USER, email: where.email.equals },
  ]);
  mocks.userUpdate.mockResolvedValue(VALID_USER);
  mocks.ensureVisibilityPolicy.mockResolvedValue(undefined);
  mocks.verifyPassword.mockResolvedValue(true);
  mocks.issueWebSession.mockResolvedValue({ access: 'access-token', refresh: 'refresh-token' });
  mocks.setAuthCookies.mockResolvedValue(undefined);
});

// ── Tests ─────────────────────────────────────────────────────────────────────

describe('password login rate limiting', () => {
  it('allows 5 failed attempts then returns 429 on the 6th', async () => {
    // Simulate invalid credentials for every attempt.
    mocks.verifyPassword.mockResolvedValue(false);
    mocks.userFindMany.mockImplementation(async ({ where }) => [
      { ...VALID_USER, email: where.email.equals },
    ]);

    const { POST } = await import('../src/app/api/auth/password/route.js');

    for (let i = 0; i < 5; i++) {
      const res = await POST(makeRequest('1.2.3.4'));
      expect(res.status).toBe(401);
    }

    const res6 = await POST(makeRequest('1.2.3.4'));
    expect(res6.status).toBe(429);
    expect(((await res6.json()) as { error: string }).error).toMatch(
      /^Too many login attempts\. Try again in \d+ minutes?\.$/,
    );
    expect(res6.headers.get('Retry-After')).toBeTruthy();
  });

  it('resets the counter after a successful login', async () => {
    // First 4 attempts fail.
    mocks.verifyPassword.mockResolvedValue(false);
    const { POST } = await import('../src/app/api/auth/password/route.js');

    for (let i = 0; i < 4; i++) {
      const res = await POST(makeRequest('5.6.7.8'));
      expect(res.status).toBe(401);
    }

    // 5th attempt succeeds — resets the counter.
    mocks.verifyPassword.mockResolvedValue(true);
    const resOk = await POST(makeRequest('5.6.7.8'));
    expect(resOk.status).toBe(200);

    // After reset, 5 more failures should still be allowed (not 429 on the 5th).
    mocks.verifyPassword.mockResolvedValue(false);
    for (let i = 0; i < 5; i++) {
      const res = await POST(makeRequest('5.6.7.8'));
      expect(res.status).toBe(401);
    }
  });

  it('tracks different IPs as separate counters', async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    const { POST } = await import('../src/app/api/auth/password/route.js');

    // Exhaust the limit for IP 1.2.3.4.
    for (let i = 0; i < 6; i++) {
      const res = await POST(makeRequest('1.2.3.4'));
      if (i < 5) {
        expect(res.status).toBe(401);
      } else {
        expect(res.status).toBe(429);
      }
    }

    // A different IP should still be able to attempt.
    const res = await POST(makeRequest('9.8.7.6'));
    expect(res.status).toBe(401);
  });

  it('tracks different emails as separate counters', async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    const { POST } = await import('../src/app/api/auth/password/route.js');

    // Exhaust the limit for user@example.com from IP 1.2.3.4.
    for (let i = 0; i < 6; i++) {
      const res = await POST(makeRequest('1.2.3.4', 'user@example.com'));
      if (i < 5) {
        expect(res.status).toBe(401);
      } else {
        expect(res.status).toBe(429);
      }
    }

    // A different email from the same IP should still be able to attempt.
    const res = await POST(makeRequest('1.2.3.4', 'other@example.com'));
    expect(res.status).toBe(401);
  });

  // Checked before the password and counted after it, the limit let a parallel burst through whole.
  it('answers at most 5 of a parallel burst', async () => {
    mocks.verifyPassword.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return false;
    });
    const { POST } = await import('../src/app/api/auth/password/route.js');
    const burst = await Promise.all(Array.from({ length: 30 }, () => POST(makeRequest('1.2.3.4'))));
    expect(burst.filter((r) => r.status === 401)).toHaveLength(5);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(25);
    expect(mocks.verifyPassword).toHaveBeenCalledTimes(5);
  });

  it('runs at most 4 password checks at once and turns the overflow away uncounted', async () => {
    let running = 0;
    let peak = 0;
    mocks.verifyPassword.mockImplementation(async () => {
      running += 1;
      peak = Math.max(peak, running);
      await new Promise((resolve) => setTimeout(resolve, 5));
      running -= 1;
      return false;
    });
    const { POST } = await import('../src/app/api/auth/password/route.js');
    const burst = await Promise.all(
      Array.from({ length: 50 }, (_, i) => POST(makeRequest(`10.0.0.${i}`, `u${i}@example.com`))),
    );
    expect(peak).toBe(4);
    const busy = burst.filter((r) => r.status === 503);
    expect(busy).toHaveLength(50 - 4 - 32);
    expect(busy[0]?.headers.get('Retry-After')).toBe('2');
    // The queue drains: a later attempt is served.
    expect((await POST(makeRequest('10.0.0.49', 'u49@example.com'))).status).toBe(401);
  });

  it('does not count an attempt that failed for another reason', async () => {
    const { POST } = await import('../src/app/api/auth/password/route.js');
    mocks.userFindMany.mockRejectedValue(new Error('db down'));
    for (let i = 0; i < 8; i++) {
      await expect(POST(makeRequest('1.2.3.4'))).rejects.toThrow('db down');
    }
  });

  it('limits one account to 20 failures from rotating addresses, in any letter case', async () => {
    mocks.verifyPassword.mockResolvedValue(false);
    const { POST } = await import('../src/app/api/auth/password/route.js');
    for (let i = 0; i < 20; i++) {
      const email = i % 2 ? 'user@example.com' : 'User@Example.com';
      expect((await POST(makeRequest(`10.0.0.${i}`, email))).status).toBe(401);
    }
    expect((await POST(makeRequest('10.0.1.1'))).status).toBe(429);
  });

  // One client changing the email on every request used to fill every slot and the whole queue.
  it('lets one address hold at most 8 attempts, so others can still sign in', async () => {
    mocks.verifyPassword.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return false;
    });
    const { POST } = await import('../src/app/api/auth/password/route.js');
    const flood = Array.from({ length: 60 }, (_, i) =>
      // Every address of one IPv6 /64 is the same client.
      POST(makeRequest(`2001:db8:1:2::${i + 1}`, `u${i}@example.com`)),
    );
    const colleague = POST(makeRequest('10.0.0.1', 'colleague@example.com'));
    const burst = await Promise.all(flood);
    expect(burst.filter((r) => r.status === 401)).toHaveLength(8);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(52);
    expect((await colleague).status).toBe(401);
    // The slots are given back.
    expect((await POST(makeRequest('2001:db8:1:2::1', 'again@example.com'))).status).toBe(401);
  });

  it('limits one address to 100 failures across accounts, which a success does not clear', async () => {
    const { POST } = await import('../src/app/api/auth/password/route.js');
    const attempt = (i: number) => POST(makeRequest('1.2.3.4', `u${i}@example.com`));
    mocks.verifyPassword.mockResolvedValue(false);
    for (let i = 0; i < 99; i++) {
      expect((await attempt(i)).status).toBe(401);
    }
    mocks.verifyPassword.mockResolvedValue(true);
    expect((await POST(makeRequest('1.2.3.4', 'own@example.com'))).status).toBe(200);
    mocks.verifyPassword.mockResolvedValue(false);
    expect((await attempt(99)).status).toBe(401);
    expect((await attempt(100)).status).toBe(429);
    expect((await POST(makeRequest('5.6.7.8', 'u100@example.com'))).status).toBe(401);
  });

  it('refuses a cross-site or non-JSON sign-in before looking at the credentials', async () => {
    const { POST } = await import('../src/app/api/auth/password/route.js');
    const cross = makeRequest('1.2.3.4');
    cross.headers.set('sec-fetch-site', 'cross-site');
    expect((await POST(cross)).status).toBe(403);
    const form = makeRequest('1.2.3.4');
    form.headers.set('content-type', 'text/plain');
    expect((await POST(form)).status).toBe(415);
    expect(mocks.userFindMany).not.toHaveBeenCalled();
  });
});
