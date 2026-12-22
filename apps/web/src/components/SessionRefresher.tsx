'use client';

import { useEffect, useRef } from 'react';

// The access token has an 8-hour TTL (packages/auth/src/tokens.ts). Without
// a client-side refresh, the user is logged out after 8 hours of inactivity
// — the refresh endpoint exists but nothing called it. This component calls
// POST /api/auth/refresh on a timer and when the tab becomes visible again,
// keeping the session alive as long as the user has the page open (or returns
// to it within the 90-day refresh-token window).
//
// It renders nothing and does nothing on the server — it's a side-effect-only
// client component mounted only in the authenticated branch of the root layout.

// Refresh 30 min before the 8-hour access token expires, so the new cookie
// is set well before the old one expires.
export const REFRESH_INTERVAL_MS = 7.5 * 60 * 60 * 1000;

// Minimum gap between visibility-triggered refreshes, to avoid hammering the
// refresh endpoint on rapid alt-tab.
const VISIBILITY_THROTTLE_MS = 60 * 1000;

export const REFRESH_PATH = '/api/auth/refresh';

// How long to wait before re-testing a 401 (see refreshSession). Long enough
// for a concurrent refresh's Set-Cookie to land, short enough that a genuinely
// dead session reaches /login promptly.
const ROTATION_RACE_RETRY_MS = 750;

/** One in-flight refresh, shared by every concurrent caller. */
let inFlight: Promise<boolean> | null = null;

function post(): Promise<Response> {
  // keepalive: a navigation must not cut the request off between the server spending the old token
  // and the browser storing the new one. A replayed token ends the session.
  return fetch(REFRESH_PATH, { credentials: 'same-origin', keepalive: true, method: 'POST' });
}

/** /login, returning to the current page after sign-in. */
function loginHref(): string {
  const { pathname, search } = window.location;
  return pathname === '/login' ? '/login' : `/login?next=${encodeURIComponent(pathname + search)}`;
}

async function doRefresh(): Promise<boolean> {
  try {
    const res = await post();
    if (res.status !== 401 && res.status !== 409) {
      return res.ok;
    }

    // Refresh tokens are single-use, so when two refreshes race (two open tabs
    // is enough) the loser presents a token that is already spent and gets a
    // 409. The winner has installed a *fresh* cookie by the time we retry. A
    // 401 means the session is over; it is re-tested the same way in case a
    // sign-in in another tab has just replaced it.
    //
    // On that 401 the server also clears the access cookie. Without that, /login
    // saw a signed-in visitor and sent them straight back here, in a loop.
    await new Promise((resolve) => setTimeout(resolve, ROTATION_RACE_RETRY_MS));
    const retry = await post();
    if (retry.ok) {
      return true;
    }
    if (retry.status === 401) {
      window.location.href = loginHref();
    }
    return false;
  } catch {
    // Network error — the next interval or visibility change will retry.
    return false;
  }
}

// Exported for testing — the effect logic, decoupled from React.
// Returns true if the refresh succeeded (2xx), false otherwise.
//
// Single-flighted: concurrent callers share one request. React's StrictMode
// double-invokes effects in development, so without this the component raced
// *itself* on every mount and produced the logout above on every page load.
export function refreshSession(): Promise<boolean> {
  inFlight ??= doRefresh().finally(() => {
    inFlight = null;
  });
  return inFlight;
}

// How long sign-out waits for a refresh that hangs.
const SIGN_OUT_WAIT_MS = 5_000;

/**
 * Signs out, after any refresh in flight has settled: its response would otherwise put a signed-in
 * cookie back. False when the server refused or could not be reached, so the session is still on.
 */
export async function signOut(): Promise<boolean> {
  if (inFlight) {
    await Promise.race([inFlight, new Promise((resolve) => setTimeout(resolve, SIGN_OUT_WAIT_MS))]);
  }
  try {
    return (await fetch('/api/auth/logout', { method: 'POST' })).ok;
  } catch {
    return false;
  }
}

export function SessionRefresher() {
  const lastRefresh = useRef(0);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | undefined;

    function onVisible() {
      if (document.visibilityState !== 'visible') {
        return;
      }
      // Throttle: don't refresh more than once per VISIBILITY_THROTTLE_MS,
      // even if the user rapidly switches tabs.
      if (Date.now() - lastRefresh.current < VISIBILITY_THROTTLE_MS) {
        return;
      }
      lastRefresh.current = Date.now();
      refreshSession();
    }

    // Refresh on mount — the access token may have expired during a long
    // tab-switch away, and the server render already showed logged-out state.
    // This pre-emptive refresh + the cookie re-set lets the next navigation
    // succeed without a full re-login.
    refreshSession();
    lastRefresh.current = Date.now();

    // Refresh on a fixed interval while the tab is open.
    timer = setInterval(refreshSession, REFRESH_INTERVAL_MS);

    // Also refresh when the tab becomes visible again (e.g. user returns
    // after switching away for a while).
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      if (timer) {
        clearInterval(timer);
      }
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, []);

  return null;
}
