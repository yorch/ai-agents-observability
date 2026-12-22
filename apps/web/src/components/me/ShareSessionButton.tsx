'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import type { ShareResult } from '@/app/me/sessions/[id]/actions';
import { lookupShareRecipient, revokeShare, shareSession } from '@/app/me/sessions/[id]/actions';
import { ArrowRightIcon } from '@/components/icons';
import { submitKeepingFields } from '@/components/ui/ActionForm';
import { Button } from '@/components/ui/Button';
import { confirmSubmit } from '@/components/ui/ConfirmButton';
import { Input, Select } from '@/components/ui/Field';
import { useActionResult } from '@/lib/use-action-result';
import { useFocusTrap } from '@/lib/use-focus-trap';
import { shareConfirmMessage } from './share-confirm';

type ActiveShare = {
  expiresAt: Date;
  grantee: string;
  id: string;
  /** False for an investigation grant an administrator approved: shown, but not revocable. */
  ownShare: boolean;
  /** Why an administrator gave the access. Null for the owner's own share. */
  reason: string | null;
  /** The grant covers every session of the owner, not only this one. */
  userWide: boolean;
};

function formatExpiry(expiresAt: Date): string {
  const ms = expiresAt.getTime() - Date.now();
  if (ms < 3_600_000) {
    return 'expires soon';
  }
  // Rounded to the nearest unit, so a share made a moment ago reads as the period chosen. Hours up
  // to two days, where half a day either way would matter.
  const hours = Math.round(ms / 3_600_000);
  return hours < 48 ? `${hours}h left` : `${Math.round(hours / 24)}d left`;
}

/** The line under a grantee: when access ends and, for a grant the owner cannot end, why it is there. */
export function shareNote(share: ActiveShare): string {
  const parts = [formatExpiry(share.expiresAt)];
  if (share.userWide) {
    parts.push('all your sessions');
  }
  if (!share.ownShare) {
    parts.push('approved by an administrator');
  }
  if (share.reason) {
    parts.push(`reason: ${share.reason}`);
  }
  return parts.join(' · ');
}

/** The link a recipient opens. It is the same for everyone the session is shared with. */
export function ShareLink({ label, url }: { label: string; url: string }) {
  const [state, setState] = useState<'copied' | 'failed' | null>(null);

  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      setState('copied');
      setTimeout(() => setState(null), 2000);
    } catch {
      // Clipboard can be denied (permissions, insecure context) — surface it
      // instead of leaving the button silently inert.
      setState('failed');
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-text-2">{label}</p>
      <div className="flex items-center gap-2">
        <Input
          size="sm"
          readOnly
          aria-label="Link to send"
          className="min-w-0 flex-1 font-mono"
          value={url}
          onFocus={(e) => e.currentTarget.select()}
        />
        <button
          type="button"
          onClick={copy}
          className="shrink-0 rounded border border-border px-2 py-1 text-[10px] text-text-2 hover:border-accent hover:text-accent transition-colors"
        >
          {state === 'copied' ? 'Copied' : 'Copy'}
        </button>
      </div>
      {state === 'failed' && (
        <p role="alert" className="text-xs text-crit">
          Could not copy. Select the link above and copy it yourself.
        </p>
      )}
    </div>
  );
}

/** The new-share form. A rejected share keeps what was typed, so a typo can be corrected. */
export function ShareForm({
  isPending,
  onShare,
  sessionId,
}: {
  isPending: boolean;
  onShare: (formData: FormData) => void;
  sessionId: string;
}) {
  return (
    // `action` stays so a submit made before hydration is replayed, not a GET.
    <form action={onShare} onSubmit={(e) => submitKeepingFields(e, onShare)} className="space-y-2">
      <input type="hidden" name="sessionId" value={sessionId} />
      <Input
        size="sm"
        className="w-full"
        type="email"
        name="email"
        required
        aria-label="Recipient email"
        placeholder="colleague@example.com"
      />
      <div className="flex items-center gap-2">
        <Select size="sm" className="flex-1" name="days" defaultValue="7" aria-label="Expiry">
          <option value="1">Expires in 1 day</option>
          <option value="7">Expires in 7 days</option>
          <option value="30">Expires in 30 days</option>
        </Select>
        <Button size="sm" type="submit" disabled={isPending}>
          {isPending ? '…' : 'Share'}
        </Button>
      </div>
    </form>
  );
}

export function ShareSessionButton({
  activeShares,
  sessionId,
}: {
  activeShares: ActiveShare[];
  sessionId: string;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [lastShared, setLastShared] = useState<{
    email: string;
    recipientLogin: string | null;
  } | null>(null);
  const [isPending, startTransition] = useTransition();
  // Revoke submits programmatically so its outcome lands next to the row that
  // was clicked instead of vanishing — the plain `<form action>` reported none.
  const revoke = useActionResult();
  const menuRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  // The trap owns Escape-to-close and focus restore; only click-outside is
  // handled here (the trap deliberately skips focus restore in that case so
  // the clicked control keeps the focus it just took).
  useFocusTrap(dialogRef, open, () => setOpen(false));
  useEffect(() => {
    if (!open) {
      return;
    }
    function onOutside(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    document.addEventListener('mousedown', onOutside);
    return () => {
      document.removeEventListener('mousedown', onOutside);
    };
  }, [open]);

  // Revoking or sharing removes the control that was used, and focus would fall to <body>, where
  // the trap hears neither Tab nor Escape. Runs after every render, whichever change caused it.
  useEffect(() => {
    if (open && document.activeElement === document.body) {
      dialogRef.current?.focus();
    }
  });

  function handleShare(formData: FormData) {
    setError(null);
    revoke.reset();
    startTransition(async () => {
      const recipient = await lookupShareRecipient(formData);
      if ('error' in recipient) {
        setError(recipient.error);
        return;
      }
      if (!window.confirm(shareConfirmMessage(formData, recipient))) {
        return;
      }
      formData.set('recipientId', recipient.recipientId);
      const result: ShareResult = await shareSession(formData);
      if ('error' in result) {
        setError(result.error);
      } else {
        setLastShared({ email: result.email, recipientLogin: result.recipientLogin });
      }
    });
  }

  function handleRevoke(formData: FormData) {
    // An earlier "Shared with …" is no longer the latest thing that happened, and may be untrue.
    setLastShared(null);
    setError(null);
    revoke.reset();
    revoke.run(() => revokeShare(formData));
  }

  // Only read while the dialog is open, so never on the server.
  const shareUrl = () => `${window.location.origin}/org/sessions/${sessionId}`;

  const count = activeShares.length;

  return (
    <div ref={menuRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        aria-haspopup="dialog"
        className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-xs text-text-2 hover:border-accent hover:text-accent transition-colors"
      >
        Share
        {count > 0 && (
          <span className="rounded-full bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent leading-none">
            {count}
          </span>
        )}
      </button>

      {open && (
        <div
          ref={dialogRef}
          role="dialog"
          aria-modal="true"
          aria-label="Share session"
          tabIndex={-1}
          className="absolute right-0 top-full mt-2 z-50 w-72 rounded-lg border border-border bg-surface shadow-xl outline-none"
        >
          <div className="px-4 pt-3 pb-2">
            <p className="text-xs font-semibold uppercase tracking-widest text-text-3">
              Share session
            </p>
          </div>

          {/* Active shares list — kept mounted while a revoke result is showing,
              so revoking the last share still reports that it worked. */}
          {(count > 0 || revoke.error || revoke.saved) && (
            <div className="border-t border-border px-4 py-2 space-y-1">
              {activeShares.map((share) => (
                <div key={share.id} className="flex items-center justify-between gap-2 py-0.5">
                  <div className="min-w-0">
                    <p className="truncate text-xs text-text">{share.grantee}</p>
                    <p className="text-[10px] text-text-3">{shareNote(share)}</p>
                  </div>
                  {share.ownShare && (
                    <form action={handleRevoke}>
                      <input type="hidden" name="grantId" value={share.id} />
                      <input type="hidden" name="sessionId" value={sessionId} />
                      <button
                        type="submit"
                        disabled={revoke.isPending}
                        title="Revoke access"
                        aria-label={`Revoke access for ${share.grantee}`}
                        onClick={confirmSubmit(`Revoke access for ${share.grantee}?`)}
                        className="rounded px-1.5 py-1 text-[10px] text-text-3 transition-colors hover:text-crit disabled:opacity-50"
                      >
                        Revoke
                      </button>
                    </form>
                  )}
                </div>
              ))}
              {revoke.error && (
                <p role="alert" className="text-[10px] text-crit">
                  {revoke.error}
                </p>
              )}
              {revoke.saved && (
                <p role="status" className="text-[10px] text-good">
                  Access revoked.
                </p>
              )}
              {!lastShared && activeShares.some((share) => share.ownShare) && (
                <ShareLink label="Link for the people you shared with:" url={shareUrl()} />
              )}
            </div>
          )}

          {/* Success notice */}
          {lastShared && (
            <div className="border-t border-border px-4 py-3 space-y-2">
              {/* The revoke paths in this same file already carry roles; this
                  success and the error below were the two that did not. */}
              <p role="status" className="text-xs text-good">
                Shared with {lastShared.email}
                {lastShared.recipientLogin && ` (@${lastShared.recipientLogin})`}
              </p>
              <ShareLink label="They are not notified. Send them this link:" url={shareUrl()} />
              <button
                type="button"
                onClick={() => {
                  setLastShared(null);
                  setError(null);
                }}
                className="inline-flex items-center gap-1 text-[10px] text-text-3 hover:text-text transition-colors"
              >
                Share with another <ArrowRightIcon size={11} />
              </button>
            </div>
          )}

          {/* New share form */}
          {!lastShared && (
            <div className="border-t border-border px-4 py-3">
              {error && (
                <p role="alert" className="mb-2 text-xs text-crit">
                  {error}
                </p>
              )}
              <ShareForm isPending={isPending} onShare={handleShare} sessionId={sessionId} />
            </div>
          )}
        </div>
      )}
    </div>
  );
}
