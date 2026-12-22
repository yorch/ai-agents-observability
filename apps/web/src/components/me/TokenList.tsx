'use client';

import { useState } from 'react';

import { Card } from '@/components/ui/Card';
import { fmtDate } from '@/lib/fmt';

type TokenInfo = {
  createdAt: string;
  expiresAt: string | null;
  id: string;
  revokedAt: string | null;
};

export function RevokeTokenButton({ token }: { token: TokenInfo }) {
  const [state, setState] = useState<'idle' | 'revoking' | 'done' | 'error'>('idle');

  async function handleRevoke() {
    if (
      !window.confirm(
        'Revoke this token? The machine that uses it stops sending telemetry until you run `aiot login` there again.',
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

export function TokenList({ tokens }: { tokens: TokenInfo[] }) {
  if (tokens.length === 0) {
    return (
      <Card>
        <p className="text-sm text-text-2">
          No hook tokens. Generate one by running <code className="font-mono">aiot login</code> from
          your terminal.
        </p>
      </Card>
    );
  }

  return (
    <div className="space-y-2">
      {tokens.map((token) => {
        const isRevoked = token.revokedAt !== null;
        const isExpired = token.expiresAt !== null && new Date(token.expiresAt) < new Date();
        return (
          <Card key={token.id}>
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0 space-y-1">
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-text">
                    {isRevoked ? 'Revoked' : isExpired ? 'Expired' : 'Active'}
                  </span>
                  {isRevoked && token.revokedAt && (
                    <span className="text-xs text-text-3">
                      {fmtDate(new Date(token.revokedAt))}
                    </span>
                  )}
                </div>
                <div className="text-xs text-text-3">
                  Created {fmtDate(new Date(token.createdAt))}
                  {token.expiresAt && (
                    <>
                      {' · '}
                      Expires {fmtDate(new Date(token.expiresAt))}
                    </>
                  )}
                </div>
              </div>
              {!isRevoked && <RevokeTokenButton token={token} />}
            </div>
          </Card>
        );
      })}
    </div>
  );
}
