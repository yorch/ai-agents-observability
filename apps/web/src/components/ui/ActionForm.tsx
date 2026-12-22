'use client';

import {
  type FormEvent,
  type ReactNode,
  startTransition,
  useActionState,
  useEffect,
  useRef,
} from 'react';
import type { ActionResult } from '@/lib/action-result';
import { useActionNotify } from './ActionNotices';

/**
 * Submits `form` through `dispatch` without React's automatic form reset. React
 * resets every uncontrolled field once a `<form action={fn}>` action settles,
 * including one that returned a rejection, which wiped what the user had typed.
 */
export function submitKeepingFields(
  e: Pick<FormEvent<HTMLFormElement>, 'currentTarget' | 'nativeEvent' | 'preventDefault'>,
  dispatch: (formData: FormData) => void,
): void {
  e.preventDefault();
  const submitter = (e.nativeEvent as SubmitEvent).submitter;
  const formData = new FormData(e.currentTarget, submitter);
  startTransition(() => dispatch(formData));
}

/**
 * A form around a server action that returns `ActionResult`, rendering the
 * outcome inline — success in `good`, rejection in `crit` — where the plain
 * `<form action={…}>` swallowed both. Children stay server-rendered. The
 * fields keep what was typed whatever the outcome; pass `resetOnSuccess` on a form
 * that adds a new thing, so it is empty for the next one. Inside `ActionNotices` the outcome
 * shows there instead.
 */
export function ActionForm({
  action,
  children,
  className,
  resetOnSuccess = false,
}: {
  action: (formData: FormData) => Promise<ActionResult>;
  children: ReactNode;
  className?: string;
  resetOnSuccess?: boolean;
}) {
  const notify = useActionNotify();
  const [state, formAction, isPending] = useActionState(
    async (_prev: ActionResult | null, formData: FormData) => {
      const result = await action(formData);
      notify?.(result);
      return result;
    },
    null,
  );
  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (resetOnSuccess && state?.ok) {
      formRef.current?.reset();
    }
  }, [resetOnSuccess, state]);

  return (
    // `action` stays so a submit made before hydration is replayed, not a GET.
    <form
      ref={formRef}
      action={formAction}
      onSubmit={(e) => submitKeepingFields(e, formAction)}
      className={className}
    >
      {children}
      {!notify && !isPending && state && !state.ok && (
        <p role="alert" className="basis-full text-xs text-crit">
          {state.error}
        </p>
      )}
      {!notify && !isPending && state?.ok && (
        <p role="status" className="basis-full text-xs text-good">
          {state.message ?? 'Saved.'}
        </p>
      )}
    </form>
  );
}
