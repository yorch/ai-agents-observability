'use client';

import { createContext, type ReactNode, useCallback, useContext, useState } from 'react';
import type { ActionResult } from '@/lib/action-result';

const NotifyContext = createContext<((result: ActionResult) => void) | null>(null);

/** Set inside `ActionNotices`: reports an outcome there instead of next to the form. */
export const useActionNotify = () => useContext(NotifyContext);

/**
 * Shows the outcome of every `ActionForm` inside it in one place that stays put. For lists where a
 * successful action moves or removes the row, and the form would take its own message with it.
 */
export function ActionNotices({ children }: { children: ReactNode }) {
  const [last, setLast] = useState<{ key: number; result: ActionResult } | null>(null);
  const notify = useCallback(
    (result: ActionResult) => setLast((prev) => ({ key: (prev?.key ?? 0) + 1, result })),
    [],
  );
  const result = last?.result;
  return (
    <NotifyContext.Provider value={notify}>
      {/* Mounted while empty, so a screen reader announces what appears in it. */}
      <div role="status" className="sticky top-16 z-30 lg:top-4">
        {result && (
          <p
            // A new node per outcome, so the same text twice is announced twice.
            key={last?.key}
            className={`mb-4 rounded-lg border px-4 py-3 text-sm ${
              result.ok
                ? 'border-good-line bg-surface text-good'
                : 'border-crit-line bg-surface text-crit'
            }`}
          >
            {result.ok ? (result.message ?? 'Saved.') : result.error}
          </p>
        )}
      </div>
      {children}
    </NotifyContext.Provider>
  );
}
