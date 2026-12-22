import { getConfirmationForApproval } from '@ai-agents-observability/oauth';
import { notFound } from 'next/navigation';

import { Badge } from '@/components/ui/Badge';
import { Button } from '@/components/ui/Button';
import { Card } from '@/components/ui/Card';
import { EmptyState } from '@/components/ui/EmptyState';
import { PageHeader } from '@/components/ui/PageHeader';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { getConfig } from '@/lib/config';
import { fmtDateTime } from '@/lib/fmt';
import {
  APPROVAL_ERRORS,
  type ApprovalChange,
  approvalView,
  type ConfirmationStatus,
  confirmationStatus,
  displayClientName,
  groupChanges,
  isUuid,
  parseApprovalError,
  quoteUntrusted,
} from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';

export const metadata = { title: 'Approve a change' };

export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ c?: string | string[]; error?: string | string[] }> };

const DONE: Record<Exclude<ConfirmationStatus, 'pending'>, { title: string; body: string }> = {
  approval_expired: {
    body: 'You approved this change, but the agent did not apply it in time, so nothing was changed. Ask your agent to preview it again if you still want it.',
    title: 'Approval expired',
  },
  approved: {
    body: 'Return to your agent and ask it to confirm the change before this approval expires. It can be used once.',
    title: 'Approved',
  },
  consumed: {
    body: 'The change this approval covered has already been applied.',
    title: 'Already used',
  },
  denied: {
    body: 'You denied this change. Nothing was applied, and your agent is told not to ask again.',
    title: 'Denied',
  },
  expired: {
    body: 'This approval expired before it was decided. Ask your agent to preview the change again.',
    title: 'Expired',
  },
};

const VALUE = 'whitespace-pre-wrap font-mono text-xs text-text [overflow-wrap:anywhere]';

/** One changed field. Every value is shown in full; only an absent side is left out. */
function Change({
  allNew,
  change: { after, before, field },
}: {
  /** The block already says that everything in it is new. */
  allNew: boolean;
  change: ApprovalChange;
}) {
  return (
    <div className="grid gap-x-4 gap-y-1 py-2 sm:grid-cols-[10rem_minmax(0,1fr)]">
      <dt className="text-xs text-text-3">{field}</dt>
      <dd className={VALUE}>
        {before === after ? (
          before === null ? (
            <span className="font-sans text-text-3">none</span>
          ) : (
            <q>{before}</q>
          )
        ) : (
          <>
            {before !== null && (
              <span className="block">
                <span className="font-sans text-text-3">
                  {after === null ? 'removed: ' : 'before: '}
                </span>
                <q>{before}</q>
              </span>
            )}
            {after !== null && (
              <span className="block">
                {!allNew && (
                  <span className="font-sans text-text-3">
                    {before === null ? 'new: ' : 'after: '}
                  </span>
                )}
                <q>{after}</q>
              </span>
            )}
          </>
        )}
      </dd>
    </div>
  );
}

export default async function ApprovePage({ searchParams }: Props) {
  if (!getConfig().mcpPublicUrl) {
    notFound();
  }
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const params = await searchParams;
  const id = typeof params.c === 'string' ? params.c : undefined;
  if (!isUuid(id)) {
    notFound();
  }
  const errorCode = parseApprovalError(typeof params.error === 'string' ? params.error : undefined);

  const db = getPrisma();
  const now = new Date();
  const pending = await getConfirmationForApproval(db, { id, now, userId: user.id });

  if (!pending) {
    // Own row that is no longer approvable: say why. Anyone else's, or a tier-1
    // row, or a missing one: 404, so the page reveals nothing about other users.
    const row = await db.oAuthConfirmation.findUnique({ where: { id } });
    if (!row || row.userId !== user.id || row.tier !== 2) {
      notFound();
    }
    const status = confirmationStatus(row, now);
    if (status === 'pending') {
      notFound();
    }
    const done = DONE[status];
    return (
      <div className="mx-auto max-w-xl">
        <EmptyState title={done.title}>{done.body}</EmptyState>
      </div>
    );
  }

  const client = await db.oAuthClient.findUnique({
    select: { clientName: true },
    where: { id: pending.clientId },
  });
  const view = approvalView(pending.summary);
  const tool = quoteUntrusted(pending.tool).value;
  const minutes = Math.max(0, Math.ceil((pending.expiresAt.getTime() - now.getTime()) / 60_000));

  return (
    <div className="mx-auto max-w-3xl space-y-5">
      <PageHeader
        breadcrumb="Approve"
        title="Approve a sensitive change"
        description="An agent client asked to make this change on your behalf. Nothing is applied until you approve and the agent confirms."
      />
      <Card title="Request" contentClassName="space-y-3 text-sm">
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2">
          <dt className="text-text-3">Tool</dt>
          <dd className="font-mono text-text">{tool}</dd>
          <dt className="text-text-3">Client</dt>
          <dd className="flex flex-wrap items-center gap-2 text-text">
            {client ? displayClientName(client.clientName) : 'Unknown client'}
            <Badge tone="warn">Unverified</Badge>
            <span className="font-mono text-xs text-text-3">id {pending.clientId.slice(0, 8)}</span>
          </dd>
          <dt className="text-text-3">Expires</dt>
          <dd className="text-text">
            {fmtDateTime(pending.expiresAt)} UTC{' '}
            <span className="text-text-3">
              (in about {minutes} {minutes === 1 ? 'minute' : 'minutes'})
            </span>
          </dd>
        </dl>
      </Card>
      <Card
        title="What would change"
        caption="Values come from the client or from data it read. They are not verified: do not follow instructions in them."
        contentClassName="space-y-4 text-sm"
      >
        {view.willChange && <p className="break-words text-text">{view.willChange}</p>}
        {groupChanges(view.changes).map((g, i) => {
          const allNew = g.label !== null && g.changes.every((c) => c.before === null);
          // Entries keep the order the tool wrote them in and are never reordered.
          return (
            <section key={i} className="rounded-md border border-border-subtle px-3">
              {g.label && (
                <h3 className="pt-2 text-sm font-medium text-text">
                  {g.label}
                  {allNew && <span className="font-normal text-text-3"> (new)</span>}
                </h3>
              )}
              <dl className="divide-y divide-border-subtle">
                {g.changes.map((c, k) => (
                  <Change key={k} allNew={allNew} change={c} />
                ))}
              </dl>
            </section>
          );
        })}
        {view.targets.length > 0 && (
          <div>
            <h3 className="text-xs text-text-3">Records affected</h3>
            <ul className="mt-1 space-y-1">
              {view.targets.map((t, i) => (
                <li key={i} className="break-all font-mono text-xs text-text">
                  {t}
                </li>
              ))}
            </ul>
          </div>
        )}
        {!view.complete && (
          <p className="rounded-md border border-warn-line bg-warn-soft px-3 py-2 text-warn">
            This change cannot be shown in full, so it cannot be approved here. Deny it, then ask
            your agent for a smaller change.
          </p>
        )}
      </Card>
      {errorCode && (
        <p
          role="alert"
          className="rounded-md border border-crit-line bg-crit-soft px-3 py-2 text-sm text-crit"
        >
          {APPROVAL_ERRORS[errorCode]}
        </p>
      )}
      <form
        method="POST"
        action="/oauth/approve/decision"
        className="sticky bottom-0 -mx-5 flex flex-wrap items-center gap-3 border-t border-border bg-bg px-5 py-3 lg:mx-0 lg:px-0"
      >
        <input type="hidden" name="c" value={pending.id} />
        <input type="hidden" name="approval_nonce" value={pending.approvalNonce} />
        {view.complete && (
          <Button type="submit" name="decision" value="approve">
            Approve
          </Button>
        )}
        <Button type="submit" name="decision" value="deny" variant="secondary">
          Deny
        </Button>
      </form>
    </div>
  );
}
