import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  REFRESH_INTERVAL_MS,
  REFRESH_PATH,
  refreshSession,
  resumeSession,
  signOut,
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

describe('signOut', () => {
  const fetchMock = vi.fn();
  let finishRefresh: (r: Response) => void = () => undefined;

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  const holdRefresh = () =>
    fetchMock.mockImplementation((url: string) =>
      url === REFRESH_PATH
        ? new Promise((resolve) => {
            finishRefresh = resolve;
          })
        : Promise.resolve(new Response(null, { status: 204 })),
    );

  it('waits for a refresh in flight, whose response would sign the browser back in', async () => {
    holdRefresh();
    refreshSession();
    const done = signOut();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    finishRefresh(new Response(null, { status: 204 }));
    expect(await done).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith('/api/auth/logout', { method: 'POST' });
  });

  it('does not wait forever for a refresh that hangs', async () => {
    vi.useFakeTimers();
    holdRefresh();
    const refresh = refreshSession();
    const done = signOut();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await done).toBe(true);
    finishRefresh(new Response(null, { status: 204 }));
    await refresh;
  });

  it('reports a refusal and a network failure', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 403 }));
    expect(await signOut()).toBe(false);
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    expect(await signOut()).toBe(false);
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

describe('resumeSession', () => {
  const fetchMock = vi.fn();
  const store = new Map<string, string>();
  const answer = (status: number) => new Response(null, { status });

  beforeEach(() => {
    vi.useFakeTimers({ advanceTimeDelta: 50, shouldAdvanceTime: true });
    fetchMock.mockReset();
    store.clear();
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('navigator', {});
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => store.set(k, v),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('is true once the refresh cookie was exchanged', async () => {
    fetchMock.mockResolvedValue(answer(204));
    expect(await resumeSession()).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('tries again when another tab won the race, whose cookie is on its way', async () => {
    fetchMock.mockResolvedValueOnce(answer(409)).mockResolvedValueOnce(answer(409));
    fetchMock.mockResolvedValue(answer(204));
    const resumed = resumeSession();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await resumed).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('gives up without retrying when there is no session', async () => {
    fetchMock.mockResolvedValue(answer(401));
    expect(await resumeSession()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('gives up on a race that never settles, and on a network failure', async () => {
    fetchMock.mockResolvedValue(answer(409));
    const resumed = resumeSession();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await resumed).toBe(false);
    fetchMock.mockRejectedValue(new TypeError('Failed to fetch'));
    expect(await resumeSession()).toBe(false);
  });

  it('does not loop when the page sends the visitor straight back to /login', async () => {
    fetchMock.mockResolvedValue(answer(204));
    expect(await resumeSession()).toBe(true);
    expect(await resumeSession()).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
