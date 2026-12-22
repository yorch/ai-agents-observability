import { beforeEach, describe, expect, it, vi } from 'vitest';

// Refresh and sign-out against a real cookie jar model: what the browser is left holding is the
// behaviour that matters (a stale access cookie caused an endless /login <-> page loop).

type Cookie = { maxAge?: number; path?: string; value: string };

const mocks = vi.hoisted(() => ({
  endWebSessions: vi.fn(),
  jar: new Map<string, Cookie>(),
  refreshTokenUser: vi.fn(),
  rotate: vi.fn(),
  verifyAccessToken: vi.fn(),
}));

vi.mock('@ai-agents-observability/auth', () => {
  class RefreshTokenError extends Error {
    constructor(readonly reason: string) {
      super(reason);
    }
  }
  return {
    endWebSessions: mocks.endWebSessions,
    RefreshTokenError,
    refreshTokenUser: mocks.refreshTokenUser,
    rotateRefreshToken: mocks.rotate,
    verifyAccessToken: mocks.verifyAccessToken,
  };
});
vi.mock('next/headers', () => ({
  cookies: async () => ({
    delete: (name: string) => mocks.jar.delete(name),
    get: (name: string) => mocks.jar.get(name),
    set: (name: string, value: string, opts: { maxAge?: number; path?: string }) =>
      mocks.jar.set(name, { value, ...opts }),
  }),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({}) }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/prisma', () => ({ getPrisma: () => ({}) }));

import { RefreshTokenError } from '@ai-agents-observability/auth';

import { POST as logout } from '../src/app/api/auth/logout/route';
import { POST as refresh } from '../src/app/api/auth/refresh/route';

const post = (site = 'same-origin') =>
  new Request('http://x/api/auth', { headers: { 'sec-fetch-site': site }, method: 'POST' });

/** Cookies the browser would still send. */
const held = () =>
  Object.fromEntries(
    [...mocks.jar].filter(([, c]) => c.maxAge !== 0).map(([name, c]) => [name, c.value]),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.jar.clear();
  mocks.jar.set('cc_access', { value: 'a1' });
  mocks.jar.set('cc_refresh_token', { value: 'r1' });
  mocks.verifyAccessToken.mockResolvedValue({ userId: 'u1' });
  mocks.refreshTokenUser.mockResolvedValue('u1');
});

describe('POST /api/auth/refresh', () => {
  it('installs the new pair on a path sign-out can read, and is not cacheable', async () => {
    mocks.rotate.mockResolvedValue({ access: 'a2', refresh: 'r2' });
    const res = await refresh(post());
    expect(res.status).toBe(204);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(held()).toEqual({ cc_access: 'a2', cc_refresh_token: 'r2' });
    expect(mocks.jar.get('cc_refresh_token')?.path).toBe('/api/auth');
  });

  it('still accepts the cookie issued by an older version, and expires it', async () => {
    mocks.jar.delete('cc_refresh_token');
    mocks.jar.set('cc_refresh', { value: 'old' });
    mocks.rotate.mockResolvedValue({ access: 'a2', refresh: 'r2' });
    await refresh(post());
    expect(mocks.rotate).toHaveBeenCalledWith(expect.anything(), 'old');
    expect(held()).toEqual({ cc_access: 'a2', cc_refresh_token: 'r2' });
    expect(mocks.jar.get('cc_refresh')).toMatchObject({ maxAge: 0, path: '/api/auth/refresh' });
  });

  it.each(['invalid', 'reused'] as const)('401 and no cookies left when %s', async (reason) => {
    mocks.rotate.mockRejectedValue(new RefreshTokenError(reason, ''));
    expect((await refresh(post())).status).toBe(401);
    expect(held()).toEqual({});
  });

  it('401 and no access cookie left when the refresh cookie is missing', async () => {
    mocks.jar.delete('cc_refresh_token');
    expect((await refresh(post())).status).toBe(401);
    expect(held()).toEqual({});
  });

  it('keeps the cookies on a lost race (409) and on a database failure (503)', async () => {
    mocks.rotate.mockRejectedValueOnce(new RefreshTokenError('race', ''));
    expect((await refresh(post())).status).toBe(409);
    mocks.rotate.mockRejectedValueOnce(new Error('db down'));
    expect((await refresh(post())).status).toBe(503);
    expect(held()).toEqual({ cc_access: 'a1', cc_refresh_token: 'r1' });
  });

  it('refuses a request from another site', async () => {
    expect((await refresh(post('same-site'))).status).toBe(403);
    expect(mocks.rotate).not.toHaveBeenCalled();
  });
});

describe('POST /api/auth/logout', () => {
  it('ends the sessions and clears every cookie', async () => {
    expect((await logout(post())).status).toBe(204);
    expect(mocks.endWebSessions).toHaveBeenCalledWith(expect.anything(), 'u1');
    expect(held()).toEqual({});
  });

  it('ends the sessions when the access token has already expired', async () => {
    mocks.verifyAccessToken.mockRejectedValue(new Error('expired'));
    await logout(post());
    expect(mocks.refreshTokenUser).toHaveBeenCalledWith(expect.anything(), 'r1');
    expect(mocks.endWebSessions).toHaveBeenCalledWith(expect.anything(), 'u1');
  });

  it('refuses a request from another site', async () => {
    expect((await logout(post('cross-site'))).status).toBe(403);
    expect(mocks.endWebSessions).not.toHaveBeenCalled();
    expect(held()).toHaveProperty('cc_access');
  });
});
