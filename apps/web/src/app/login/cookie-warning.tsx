'use client';

import { useSyncExternalStore } from 'react';

type Problem = 'blocked' | 'insecure' | null;

const subscribe = () => () => undefined;

/**
 * Says why signing in cannot work when the browser will not store the session cookies. Without it a
 * correct password just leads back to an empty form. `secureCookies` is false in development, where
 * the cookies are not marked Secure.
 */
export function CookieWarning({
  publicUrl,
  secureCookies,
}: {
  /** The HTTPS address of this app, when configured. */
  publicUrl: string | null;
  secureCookies: boolean;
}) {
  const problem = useSyncExternalStore<Problem>(
    subscribe,
    () => {
      if (!navigator.cookieEnabled) {
        return 'blocked';
      }
      // True for HTTPS and for localhost, the same rule browsers apply to Secure cookies.
      return secureCookies && !window.isSecureContext ? 'insecure' : null;
    },
    () => null,
  );
  if (!problem) {
    return null;
  }
  return (
    <div
      role="alert"
      className="space-y-2 rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-sm text-text"
    >
      {problem === 'blocked' ? (
        <p>Your browser blocks cookies for this site, so you cannot sign in. Allow them first.</p>
      ) : (
        <>
          <p className="font-medium text-warn">You cannot sign in over plain HTTP.</p>
          <p>
            This page was opened without HTTPS, so your browser will not store the sign-in cookies.{' '}
            {publicUrl ? (
              <>
                Open{' '}
                <a href={publicUrl} className="text-accent underline">
                  {publicUrl}
                </a>{' '}
                instead.
              </>
            ) : (
              'Open it over HTTPS, or ask your administrator to set that up.'
            )}
          </p>
        </>
      )}
    </div>
  );
}
