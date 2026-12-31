'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/Button';
import { Field, Input } from '@/components/ui/Field';

type Props = { next?: string };

export function PasswordForm({ next }: Props) {
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setPending(true);

    const data = new FormData(e.currentTarget);
    const email = data.get('email') as string;
    const password = data.get('password') as string;

    try {
      const res = await fetch('/api/auth/password', {
        body: JSON.stringify({ email, next, password }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });

      if (res.ok) {
        const { redirect } = (await res.json()) as { redirect?: string };
        // A full page load, not a client transition: `next` can be the OAuth consent page, whose
        // form only works under the CSP of its own document (no `form-action`).
        window.location.assign(redirect ?? '/me');
        return;
      } else {
        // A proxy's 502 page is not JSON; parsing it threw, and the catch below called
        // that a network error.
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        setError(
          typeof body?.error === 'string'
            ? body.error
            : res.status >= 500
              ? 'The server could not sign you in right now. Try again in a moment.'
              : 'Sign in failed',
        );
      }
    } catch {
      setError('Network error — please try again');
    } finally {
      setPending(false);
    }
  }

  return (
    <form method="post" onSubmit={handleSubmit} className="space-y-3">
      <Field label="Email" htmlFor="email">
        <Input
          id="email"
          name="email"
          type="email"
          required
          autoComplete="email"
          placeholder="you@example.com"
        />
      </Field>
      <Field label="Password" htmlFor="password">
        <Input
          id="password"
          name="password"
          type="password"
          required
          autoComplete="current-password"
          placeholder="••••••••"
        />
      </Field>
      {error && (
        <p role="alert" className="text-xs text-crit">
          {error}
        </p>
      )}
      <Button type="submit" variant="secondary" disabled={pending} className="w-full">
        {pending ? 'Signing in…' : 'Sign in with email'}
      </Button>
    </form>
  );
}
