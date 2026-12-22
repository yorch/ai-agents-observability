'use client';

import { useState } from 'react';

import { Card } from '@/components/ui/Card';
import { fmtDate, fmtDateTime } from '@/lib/fmt';

export type TokenInfo = {
  createdAt: string;
  expiresAt: string | null;
  id: string;
  lastUsedAt: string | null;
  machineLabel: string | null;
  revokedAt: string | null;
};

/** Tokens from a login with an older `aiot`, which did not send a name. */
const UNNAMED = 'Unnamed machine';

export function RevokeTokenButton({ token }: { token: TokenInfo }) {
  const [state, setState] = useState<'idle' | 'revoking' | 'done' | 'error'>('idle');

  async function handleRevoke() {
    if (
      !window.confirm(
        `Revoke the token of ${token.machineLabel ?? 'this unnamed machine'}? It stops sending telemetry until you run \`aiot login\` there again.`,
      )
    ) {
      return;
    }
    setState('revoking');
    try {
      const res = await fetch('/api/auth/token/revoke', {
        body: JSON.stringify({ tokenId: token.id }),
        headers: { 'Content-Type': 'application/json' },
        method: 'POST',
      });
      if (res.ok) {
        setState('done');
        // Reload the page to show the updated token list.
        window.location.reload();
      } else {
        setState('error');
      }
    } catch {
      setState('error');
    }
  }

  if (state === 'done') {
    return <span className="text-sm text-text-3">Revoked</span>;
  }

  return (
    <div className="flex flex-col items-end gap-1">
      <button
        type="button"
        onClick={handleRevoke}
        aria-label={state === 'revoking' ? undefined : `Revoke ${token.machineLabel ?? UNNAMED}`}
        disabled={state === 'revoking'}
        className="text-sm text-crit hover:underline disabled:opacity-50"
      >
        {state === 'revoking' ? 'Revoking…' : 'Revoke'}
      </button>
      {/*
        `error` was set and never rendered: the button simply re-enabled, so a
        failed revoke was indistinguishable from one that had not been clicked —
        and the credential the user believed they had just killed was still live.
        A silent failure is bad anywhere; on a revoke path it is a security bug.
        role="alert" so it is announced rather than only seen.
      */}
      {state === 'error' ? (
        <span className="text-xs text-crit" role="alert">
          Could not revoke — try again.
        </span>
      ) : null}
    </div>
  );
}

/** One card per token. `ended` lists tokens that no longer work, which cannot be revoked. */
export function TokenList({ ended = false, tokens }: { ended?: boolean; tokens: TokenInfo[] }) {
  return (
    <div className="space-y-2">
      {tokens.map((token) => (
        <Card key={token.id}>
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0 space-y-1">
              <p className="text-sm font-medium text-text [overflow-wrap:anywhere]">
                {token.machineLabel ?? UNNAMED}
              </p>
              <p className="text-xs text-text-3">
                {token.revokedAt
                  ? `Revoked ${fmtDate(new Date(token.revokedAt))}`
                  : ended && token.expiresAt
                    ? `Expired ${fmtDate(new Date(token.expiresAt))}`
                    : token.lastUsedAt
                      ? `Last used ${fmtDateTime(new Date(token.lastUsedAt))} UTC`
                      : 'No use recorded yet'}
              </p>
              <p className="text-xs text-text-3">
                Created {fmtDateTime(new Date(token.createdAt))} UTC
                {!ended && token.expiresAt && <> · Expires {fmtDate(new Date(token.expiresAt))}</>}
              </p>
            </div>
            {!ended && <RevokeTokenButton token={token} />}
          </div>
        </Card>
      ))}
    </div>
  );
}
