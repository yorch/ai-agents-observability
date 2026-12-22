'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState, useTransition } from 'react';
import { cancelDeletion } from '@/app/me/settings/privacy/actions';
import { Button } from '@/components/ui/Button';

type Outcome = { ok: boolean; text: string };

/** Asks for the deletion, or shows the pending request and withdraws it. */
export function DeleteDataButton({ requestedAt }: { requestedAt: string | null }) {
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [isPending, startTransition] = useTransition();
  const router = useRouter();
  const outcomeRef = useRef<HTMLParagraphElement>(null);

  // The button that was pressed is replaced by the other one, so focus would fall to <body> and
  // the next Tab restart from the top. The outcome becomes the reader's position instead; it is
  // focusable only from here, never in the tab order.
  useEffect(() => {
    if (outcome) {
      outcomeRef.current?.focus();
    }
  }, [outcome]);

  function run(action: () => Promise<Outcome>) {
    setOutcome(null);
    startTransition(async () => {
      try {
        setOutcome(await action());
      } catch {
        setOutcome({ ok: false, text: 'Network error. Check your connection and try again.' });
      }
    });
  }

  function handleRequest() {
    if (!window.confirm('Delete your account and all your data? You can cancel until it runs.')) {
      return;
    }
    run(async () => {
      const res = await fetch('/api/me/delete', {
        body: JSON.stringify({ reason: 'user_requested' }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (res.ok || res.status === 409) {
        // Also after a refusal: another tab may have asked already.
        router.refresh();
      }
      if (res.ok) {
        return { ok: true, text: 'Deletion request received.' };
      }
      if (res.status === 409) {
        // The one refusal the user can act on; the server says how.
        return { ok: false, text: ((await res.json()) as { error: string }).error };
      }
      return { ok: false, text: 'The deletion request failed. Try again.' };
    });
  }

  function handleCancel() {
    run(async () => {
      const result = await cancelDeletion(new FormData());
      return result.ok
        ? { ok: true, text: result.message ?? 'Deletion cancelled.' }
        : { ok: false, text: result.error };
    });
  }

  return (
    <div className="space-y-2">
      {requestedAt ? (
        <>
          <p className="text-sm font-medium text-text">
            You asked for deletion on {requestedAt}. Your data will be removed within 30 days.
          </p>
          <Button variant="secondary" onClick={handleCancel} disabled={isPending}>
            {isPending ? 'Cancelling…' : 'Cancel deletion'}
          </Button>
        </>
      ) : (
        <Button variant="danger" onClick={handleRequest} disabled={isPending}>
          {isPending ? 'Requesting…' : 'Delete my data'}
        </Button>
      )}
      {outcome && (
        <p
          ref={outcomeRef}
          role={outcome.ok ? 'status' : 'alert'}
          tabIndex={-1}
          className={`text-sm outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent ${outcome.ok ? 'text-text-2' : 'text-crit'}`}
        >
          {outcome.text}
        </p>
      )}
    </div>
  );
}
