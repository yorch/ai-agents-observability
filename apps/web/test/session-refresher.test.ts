import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  REFRESH_INTERVAL_MS,
  REFRESH_PATH,
  refreshSession,
} from '../src/components/SessionRefresher';

// The SessionRefresher is a side-effect-only client component. We test the
// extracted refreshSession function and the exported constants directly —
// the React effect wiring (setInterval + addEventListener) is straightforward
// and verified by the component rendering without errors in the build.

describe('SessionRefresher constants', () => {
  it('refreshes 30 min before the 8-hour access token expires', () => {
    // 7.5 hours = 7.5 * 60 * 60 * 1000 ms. This must be less than the 8-hour
    // access token TTL (packages/auth/src/tokens.ts:ACCESS_TOKEN_TTL_MS).
    expect(REFRESH_INTERVAL_MS).toBe(7.5 * 60 * 60 * 1000);
    expect(REFRESH_INTERVAL_MS).toBeLessThan(8 * 60 * 60 * 1000);
  });

  it('targets the refresh endpoint', () => {
    expect(REFRESH_PATH).toBe('/api/auth/refresh');
  });
});

describe('refreshSession', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('window', {
      location: { href: '', pathname: '/team/acme~core', search: '?tab=a&b=1' },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('calls POST /api/auth/refresh with same-origin credentials', async () => {
    await refreshSession();
    expect(fetchMock).toHaveBeenCalledWith(REFRESH_PATH, {
      credentials: 'same-origin',
      keepalive: true,
      method: 'POST',
    });
  });

  it('returns true on a 2xx response', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    const result = await refreshSession();
    expect(result).toBe(true);
  });

  it('redirects to /login when a 401 is confirmed by a second attempt', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const pending = refreshSession();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.location.href).toBe('/login?next=%2Fteam%2Facme~core%3Ftab%3Da%26b%3D1');
    vi.useRealTimers();
  });

  // Regression: refresh tokens are single-use, so two concurrent refreshes
  // leave the loser holding a spent token and receiving a 409 — even though the
  // winner just installed fresh cookies and the session is perfectly alive.
  // Treating that as fatal logged people out with two tabs open.
  it('does not log out when a concurrent refresh won the rotation race', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(new Response('Already rotated', { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    const pending = refreshSession();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.location.href).toBe('');
    vi.useRealTimers();
  });

  it('does not log out when the race is lost twice', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(new Response('Already rotated', { status: 409 }));
    const pending = refreshSession();
    await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(window.location.href).toBe('');
    vi.useRealTimers();
  });

  // StrictMode double-invokes effects in development, so the component used to
  // race itself on every mount and produce the 401 above on every page load.
  it('shares one in-flight request between concurrent callers', async () => {
    const [first, second] = await Promise.all([refreshSession(), refreshSession()]);
    expect(first).toBe(true);
    expect(second).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('starts a fresh request once the previous one has settled', async () => {
    await refreshSession();
    await refreshSession();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('returns false on a 5xx server error — the next interval retries', async () => {
    fetchMock.mockResolvedValue(new Response('Internal Server Error', { status: 500 }));
    const result = await refreshSession();
    expect(result).toBe(false);
    expect(window.location.href).toBe('');
  });

  it('returns false on a network error — swallows it for retry', async () => {
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    const result = await refreshSession();
    expect(result).toBe(false);
  });
});
