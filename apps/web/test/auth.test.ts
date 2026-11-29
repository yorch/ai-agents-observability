import { beforeEach, describe, expect, it, vi } from 'vitest';

const cookieStore = new Map<
  string,
  { options: Record<string, unknown> | undefined; value: string }
>();

vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => cookieStore.get(name),
    set: (name: string, value: string, options?: Record<string, unknown>) =>
      cookieStore.set(name, { options, value }),
  }),
}));

vi.mock('@ai-agents-observability/db', () => ({
  createClient: vi.fn(() => ({
    user: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
        if (where.id === 'u1') {
          return {
            createdAt: new Date(),
            deactivatedAt: null,
            displayName: 'Jorge',
            email: 'jorge@example.com',
            githubId: 1n,
            githubLogin: 'jorge',
            id: 'u1',
            lastSeenAt: null,
            primaryTeamId: null,
          };
        }
        return null;
      }),
    },
  })),
  Prisma: {
    empty: { strings: [''], values: [] },
    sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
  },
  // Identity: this suite asserts on the mock client's calls. That the real
  // extension actually filters is proven by test/run-kind-coverage.test.ts and
  // against a live database, not here.
  withInteractiveOnly: <T>(c: T): T => c,
}));

vi.mock('@ai-agents-observability/auth', () => ({
  verifyAccessToken: vi.fn(async (token: string) => {
    if (token === 'good') {
      return { kind: 'ACCESS', userId: 'u1' };
    }
    throw new Error('bad token');
  }),
}));

beforeEach(() => {
  cookieStore.clear();
  // getPrisma() reads DATABASE_URL on first call; provide a placeholder so the
  // lazy client constructs without requireEnv throwing.
  process.env.DATABASE_URL = 'postgresql://test:test@x:5432/x';
});

describe('sanitizeNext', () => {
  it('passes same-origin absolute paths', async () => {
    const { sanitizeNext } = await import('../src/lib/session-cookie.js');
    expect(sanitizeNext('/me/sessions/abc')).toBe('/me/sessions/abc');
    // Normalised pathnames that start with // are protocol-relative downstream.
    expect(sanitizeNext('/..//evil.com')).toBeNull();
    expect(sanitizeNext('/a/..//evil.com/x?y=1')).toBeNull();
    expect(sanitizeNext('/')).toBe('/');
  });

  it('rejects protocol-relative and absolute URLs (open-redirect guard)', async () => {
    const { sanitizeNext } = await import('../src/lib/session-cookie.js');
    expect(sanitizeNext('//evil.example/x')).toBeNull();
    expect(sanitizeNext('https://evil.example/x')).toBeNull();
    expect(sanitizeNext('javascript:alert(1)')).toBeNull();
    expect(sanitizeNext('')).toBeNull();
    expect(sanitizeNext(undefined)).toBeNull();
    expect(sanitizeNext(null)).toBeNull();
  });

  it.each([
    '/\\evil.example',
    '/\\\\evil.example',
    '\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    '/\r/evil.example',
    '/\u0000/evil.example',
    '/me\u007f',
    '/\u2028evil',
    '/%5Cevil.example',
    '/%5cevil.example',
    '/%255Cevil.example',
    '/%2Fevil.example',
    '/%2f%2fevil.example',
    '/%252Fevil.example',
    '/%09/evil.example',
    '/%0a/evil.example',
    '/%0D/evil.example',
    '/%00',
    '///evil.example',
    '/ /evil.example'.replace(' ', '\t'),
    'http:evil.example',
    'https:/evil.example',
    '//evil.example',
    ' /me',
    'data:text/html,x',
    'me/x',
    '?x=/me',
  ])('rejects %j', async (value) => {
    const { sanitizeNext } = await import('../src/lib/session-cookie.js');
    expect(sanitizeNext(value)).toBeNull();
  });

  it('fails closed when the path is still decoding after the max rounds (F6)', async () => {
    const { sanitizeNext } = await import('../src/lib/session-cookie.js');
    // `/` + 6 layers of encoding of "2F": still changing after 5 rounds.
    let hidden = '%2F';
    for (let i = 0; i < 5; i++) {
      hidden = hidden.replace('%', '%25');
    }
    expect(sanitizeNext(`/${hidden}evil`)).toBeNull();
    // Converges within the budget, nothing unsafe: still accepted.
    expect(sanitizeNext('/a%2520b')).toBe('/a%2520b');
  });

  it.each([
    '/me',
    '/me?x=1&y=%20z',
    '/me#frag',
    '/team/a%20b',
    '/a/b%2Fc',
    '/me?next=%5C',
    '/me?q=100%',
  ])('keeps %j', async (value) => {
    const { sanitizeNext } = await import('../src/lib/session-cookie.js');
    expect(sanitizeNext(value)).toBe(value);
  });
});

describe('clearOAuthCookies', () => {
  it('expires the callback state and next cookies', async () => {
    const { clearOAuthCookies, COOKIE_NEXT, COOKIE_STATE } = await import(
      '../src/lib/session-cookie.js'
    );
    const headers = await import('next/headers');
    const jar = await headers.cookies();
    jar.set(COOKIE_STATE, 'state');
    jar.set(COOKIE_NEXT, '/me');

    await clearOAuthCookies();

    expect(jar.get(COOKIE_STATE)).toMatchObject({
      options: { httpOnly: true, maxAge: 0, path: '/api/auth/callback', sameSite: 'lax' },
      value: '',
    });
    expect(jar.get(COOKIE_NEXT)).toMatchObject({
      options: { httpOnly: true, maxAge: 0, path: '/api/auth/callback', sameSite: 'lax' },
      value: '',
    });
  });
});

describe('currentUser', () => {
  it('returns null when no cookie is set', async () => {
    const { currentUser } = await import('../src/lib/auth.js');
    const user = await currentUser();
    expect(user).toBeNull();
  });

  it('returns the user when the cookie verifies', async () => {
    const headers = await import('next/headers');
    const jar = await headers.cookies();
    jar.set('cc_access', 'good');

    const { currentUser } = await import('../src/lib/auth.js');
    const user = await currentUser();
    expect(user?.displayName).toBe('Jorge');
  });

  it('returns null when the token is invalid', async () => {
    const headers = await import('next/headers');
    const jar = await headers.cookies();
    jar.set('cc_access', 'bad');

    const { currentUser } = await import('../src/lib/auth.js');
    const user = await currentUser();
    expect(user).toBeNull();
  });
});
