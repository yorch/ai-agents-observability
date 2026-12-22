'use client';

import { type ReactNode, useEffect, useState } from 'react';

import { resumeSession } from '@/components/SessionRefresher';

/**
 * Tries to continue an existing session before asking for a sign-in, then opens the page the
 * visitor wanted. Shows `children` (the sign-in options) when there is no session to continue.
 */
export function ResumeSession({ children, next }: { children: ReactNode; next: string }) {
  const [checking, setChecking] = useState(true);

  useEffect(() => {
    let left = false;
    resumeSession().then((resumed) => {
      if (left) {
        return;
      }
      if (resumed) {
        // The server never sees the fragment, but the browser keeps it across the redirect to
        // /login. `replace`, so that Back does not lead here.
        const { hash } = window.location;
        window.location.replace(next.includes('#') ? next : next + hash);
      } else {
        setChecking(false);
      }
    });
    return () => {
      left = true;
    };
  }, [next]);

  if (checking) {
    return (
      <p role="status" className="text-center text-sm text-text-2">
        Checking whether you are signed in…
      </p>
    );
  }
  return children;
}
