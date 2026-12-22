'use client';

import {
  type FormEvent,
  type ReactNode,
  startTransition,
  useActionState,
  useEffect,
  useRef,
  useState,
} from 'react';
import type { ActionResult } from '@/lib/action-result';
import { useActionNotify } from './ActionNotices';
import { Button } from './Button';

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
 * Submits unless a submit is already running, so a double click sends one request. `inFlight` is
 * a ref rather than `isPending`: the second click can arrive before the pending state renders.
 */
export function submitOnce(
  e: Parameters<typeof submitKeepingFields>[0],
  dispatch: (formData: FormData) => void,
  inFlight: { current: boolean },
): void {
  if (inFlight.current) {
    e.preventDefault();
    return;
  }
  inFlight.current = true;
  submitKeepingFields(e, dispatch);
}

/**
 * A form around a server action that returns `ActionResult`, rendering the
 * outcome inline — success in `good`, rejection in `crit` — where the plain
 * `<form action={…}>` swallowed both. Children stay server-rendered. The
 * fields keep what was typed whatever the outcome; pass `resetOnSuccess` on a form
 * that adds a new thing, so it is empty for the next one. While a submit runs the form takes no
 * other. Inside `ActionNotices` the outcome shows there instead. A rejection with `confirm` always
 * shows here, with the button that carries the confirmation.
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
      if (result.ok || !result.confirm) {
        notify?.(result);
      }
      return result;
    },
    null,
  );
  const formRef = useRef<HTMLFormElement>(null);
  const inFlight = useRef(false);
  const [dismissed, setDismissed] = useState<ActionResult | null>(null);

  useEffect(() => {
    if (!isPending) {
      inFlight.current = false;
      return;
    }
    const buttons = [...(formRef.current?.querySelectorAll('button') ?? [])].filter(
      (b) => b.type === 'submit' && !b.disabled,
    );
    for (const b of buttons) {
      b.disabled = true;
    }
    return () => {
      for (const b of buttons) {
        b.disabled = false;
      }
    };
  }, [isPending]);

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
      onSubmit={(e) => submitOnce(e, formAction, inFlight)}
      className={className}
    >
      {children}
      {(!notify || (state && !state.ok && state.confirm)) &&
        !isPending &&
        state &&
        !state.ok &&
        state !== dismissed && (
          <p role="alert" className="basis-full text-xs text-crit">
            {state.error}
          </p>
        )}
      {!isPending && state && !state.ok && state.confirm && state !== dismissed && (
        <span className="flex basis-full flex-wrap gap-2">
          <Button
            type="submit"
            size="sm"
            variant="danger"
            name="confirm"
            value={state.confirm.value}
          >
            {state.confirm.label}
          </Button>
          <Button size="sm" variant="secondary" onClick={() => setDismissed(state)}>
            Cancel
          </Button>
        </span>
      )}
      {!notify && !isPending && state?.ok && (
        <p role="status" className="basis-full text-xs text-good">
          {state.message ?? 'Saved.'}
        </p>
      )}
    </form>
  );
}
