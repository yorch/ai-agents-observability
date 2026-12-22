'use client';

import { useState, useTransition } from 'react';

import { SignOutIcon } from '@/components/icons';
import { signOut } from '@/components/SessionRefresher';

/**
 * Sign-out. Lives in the rail footer beside the account identity — it was
 * previously the last item of the dropdown the rail replaced.
 */
export function SignOutButton() {
  const [pending, startTransition] = useTransition();
  const [failed, setFailed] = useState(false);

  return (
    <div className="relative">
      <button
        type="button"
        disabled={pending}
        onClick={() => {
          setFailed(false);
          startTransition(async () => {
            if (await signOut()) {
              window.location.href = '/login';
            } else {
              // Going to /login would bounce a still signed-in user straight back.
              setFailed(true);
            }
          });
        }}
        className="inline-flex h-8 w-8 items-center justify-center rounded-md text-text-3 transition-colors hover:bg-surface-2 hover:text-text-2 disabled:opacity-50"
        title="Sign out, also in your other browsers"
        aria-label="Sign out"
      >
        <SignOutIcon size={15} />
      </button>
      {failed && (
        <p
          role="alert"
          className="absolute right-0 z-50 w-48 rounded-lg border border-border bg-surface px-3 py-2 text-xs text-crit shadow-xl max-lg:top-full max-lg:mt-2 lg:bottom-full lg:mb-2"
        >
          Could not sign you out. You are still signed in. Try again, or tell your administrator if
          it keeps failing.
        </p>
      )}
    </div>
  );
}
