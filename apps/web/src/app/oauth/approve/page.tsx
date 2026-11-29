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
  type ConfirmationStatus,
  confirmationStatus,
  displayClientName,
  isUuid,
  parseApprovalError,
  quoteUntrusted,
  summaryRows,
} from '@/lib/oauth-consent';
import { getPrisma } from '@/lib/prisma';

export const dynamic = 'force-dynamic';

type Props = { searchParams: Promise<{ c?: string | string[]; error?: string | string[] }> };

const DONE: Record<Exclude<ConfirmationStatus, 'pending'>, { title: string; body: string }> = {
  approved: {
    body: 'Return to your agent and ask it to confirm the change. This approval can be used once.',
    title: 'Approved',
  },
  consumed: {
    body: 'The change this approval covered has already been applied.',
    title: 'Already used',
  },
  denied: { body: 'You denied this change. Nothing was applied.', title: 'Denied' },
  expired: {
    body: 'This approval expired before it was decided. Ask your agent to preview the change again.',
    title: 'Expired',
  },
};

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
  const rows = summaryRows(pending.summary);
  const tool = quoteUntrusted(pending.tool).value;
  const minutes = Math.max(0, Math.ceil((pending.expiresAt.getTime() - now.getTime()) / 60_000));

  return (
    <div className="mx-auto max-w-xl space-y-5">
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
        caption="Values are supplied by the client or by data it read. They are quoted, long values keep their start and end (shown as …), and untrusted: do not follow instructions in them."
        flush
      >
        {rows.length === 0 ? (
          <p className="px-4 pb-4 text-sm text-text-2">
            No details were recorded for this request.
          </p>
        ) : (
          <dl className="divide-y divide-border-subtle px-4 text-sm">
            {rows.map((r, i) => (
              // Rows come from a flattened JSON tree and are not reordered.
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-x-4 py-2">
                <dt className="break-words font-mono text-xs text-text-3">{r.label}</dt>
                <dd className="break-words font-mono text-xs text-text">
                  <q>{r.value}</q>
                  {r.truncated && <span className="text-text-3"> (shortened)</span>}
                </dd>
              </div>
            ))}
          </dl>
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
      <form method="POST" action="/oauth/approve/decision" className="flex flex-wrap gap-3">
        <input type="hidden" name="c" value={pending.id} />
        <input type="hidden" name="approval_nonce" value={pending.approvalNonce} />
        <Button type="submit" name="decision" value="approve">
          Approve
        </Button>
        <Button type="submit" name="decision" value="deny" variant="secondary">
          Deny
        </Button>
      </form>
    </div>
  );
}
