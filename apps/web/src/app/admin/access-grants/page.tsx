import { personLabel } from '@ai-agents-observability/access';
import { DEFAULT_GRANT_HOURS } from '@ai-agents-observability/actions';
import {
  type AccessGrantParties,
  describeAccessGrants,
  type GrantPerson,
  listAccessGrants,
} from '@ai-agents-observability/queries/page-queries/admin';
import { agentDisplayName } from '@ai-agents-observability/schemas';
import type { ReactNode } from 'react';
import { ApproveAllButton } from '@/components/admin/ApproveAllButton';
import {
  ActionForm,
  ActionNotices,
  Badge,
  type BadgeTone,
  Button,
  ButtonLink,
  Card,
  ConfirmButton,
  Input,
  PageHeader,
} from '@/components/ui';
import { fmtDateTime } from '@/lib/fmt';
import { type GrantStatus, grantStatus, isGrantExpiringSoon } from '@/lib/grant-policy';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';
import { enumLabel } from '@/lib/session-labels';
import { approveAllPending, approveGrant, revokeGrant } from './actions';

export const metadata = { title: 'Access grants · Admin' };

export const dynamic = 'force-dynamic';

type Grant = {
  expiresAt: Date | null;
  grantedAt: Date | null;
  granteeUserId: string;
  id: string;
  justification: string;
  requestedAt: Date;
  revokedAt: Date | null;
  scope: string;
  targetSessionId: string | null;
  targetUserId: string | null;
};

const STATUS_TONE: Record<GrantStatus, BadgeTone> = {
  active: 'good',
  declined: 'crit',
  expired: 'neutral',
  pending: 'warn',
  revoked: 'crit',
};

const SCOPE_LABEL: Record<string, string> = {
  SINGLE_SESSION: 'Single session',
  USER_SESSIONS: 'All sessions of one user',
};

const status = (g: Grant) => grantStatus(g);

function expiringSoon(g: Grant): boolean {
  return status(g) === 'active' && isGrantExpiringSoon(g.expiresAt);
}

/** The grant-lifetime box, identical on the per-row and bulk approve forms. */
function HoursInput({ id }: { id: string }) {
  return (
    <label htmlFor={id} className="flex items-center gap-1.5 text-xs text-text-2">
      Lifetime (hours)
      <Input
        id={id}
        size="sm"
        type="number"
        name="hours"
        min={1}
        max={720}
        placeholder={String(DEFAULT_GRANT_HOURS)}
        className="w-20 text-right"
      />
    </label>
  );
}

/** Name, login and email, so two people with the same display name stay apart. */
function Person({ person }: { person: GrantPerson }) {
  const handle = person.githubLogin ? `@${person.githubLogin}` : null;
  const [name, ...rest] = [person.displayName, handle, person.email].filter(Boolean);
  return (
    <>
      <span className="text-text">{name ?? person.id}</span>
      {rest.length > 0 && <span className="text-text-3"> · {rest.join(' · ')}</span>}
      {person.deactivatedAt && <span className="text-warn"> · deactivated</span>}
    </>
  );
}

function Fact({ children, label }: { children: ReactNode; label: string }) {
  return (
    <div className="grid grid-cols-[7rem_1fr] gap-2">
      <dt className="text-text-3">{label}</dt>
      <dd className="min-w-0 text-text-2 [overflow-wrap:anywhere]">{children}</dd>
    </div>
  );
}

/** "ines: all sessions of bob", for the bulk confirmation. */
function requestLine(g: Grant, parties: AccessGrantParties | undefined): string {
  const who = personLabel(parties?.requester ?? {});
  const owner = parties?.owner ? personLabel(parties.owner) : null;
  if (!owner) {
    return `${who}: matches nothing, will be closed`;
  }
  return g.scope === 'SINGLE_SESSION'
    ? `${who}: one session of ${owner}`
    : `${who}: all sessions of ${owner}`;
}

function GrantCard({
  g,
  isOwn,
  parties,
}: {
  g: Grant;
  /** The viewing admin filed this request, so another admin must decide it. */
  isOwn: boolean;
  parties: AccessGrantParties | undefined;
}) {
  const st = status(g);
  const single = g.scope === 'SINGLE_SESSION';
  const { approver = null, owner = null, requester = null, session = null } = parties ?? {};
  return (
    <Card className="text-sm" contentClassName="space-y-3">
      <div className="flex flex-wrap items-center gap-2 text-xs text-text-3">
        <Badge tone={STATUS_TONE[st]}>{st}</Badge>
        <span>requested {fmtDateTime(g.requestedAt)} UTC</span>
        {expiringSoon(g) && (
          <span className="rounded bg-warn-soft px-1.5 py-0.5 text-warn">expiring soon</span>
        )}
      </div>
      <dl className="space-y-1.5 text-xs">
        <Fact label="Requested by">
          {requester ? (
            <>
              <Person person={requester} />
              <span className="text-text-3"> · {enumLabel(requester.orgRole)}</span>
            </>
          ) : (
            'Unknown account'
          )}
        </Fact>
        <Fact label="Whose data">
          {owner ? (
            <Person person={owner} />
          ) : (
            <span className="text-crit">
              {single
                ? `No session has the ID ${g.targetSessionId}`
                : 'No account matches this request; approving it closes it'}
            </span>
          )}
        </Fact>
        <Fact label="Scope">
          {SCOPE_LABEL[g.scope] ?? g.scope}
          {session && (
            <span className="text-text-3">
              {' '}
              · {fmtDateTime(session.startedAt)} UTC · {agentDisplayName(session.agentType)}
              {session.repo && ` · ${session.repo}`} · {g.targetSessionId}
            </span>
          )}
        </Fact>
        <Fact label="Reason">{g.justification}</Fact>
        <Fact label="Duration">
          {st === 'pending'
            ? `${DEFAULT_GRANT_HOURS} hours from approval by default`
            : g.grantedAt
              ? g.revokedAt
                ? `${fmtDateTime(g.grantedAt)} UTC, revoked ${fmtDateTime(g.revokedAt)} UTC (was to end ${fmtDateTime(g.expiresAt)} UTC)`
                : `${fmtDateTime(g.grantedAt)} to ${fmtDateTime(g.expiresAt)} UTC`
              : `Declined ${fmtDateTime(g.revokedAt)} UTC, never gave access`}
        </Fact>
        {approver && (
          <Fact label="Approved by">
            <Person person={approver} />
          </Fact>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        {st === 'pending' && isOwn && (
          <p className="text-xs text-text-3">Your own request: another admin must approve it.</p>
        )}
        {st === 'pending' && !isOwn && (
          <ActionForm action={approveGrant} className="inline-flex flex-wrap items-center gap-2">
            <input type="hidden" name="id" value={g.id} />
            <HoursInput id={`hours-${g.id}`} />
            <Button size="sm" type="submit">
              Approve
            </Button>
          </ActionForm>
        )}
        {st === 'pending' && (
          <ActionForm action={revokeGrant}>
            <input type="hidden" name="id" value={g.id} />
            <ConfirmButton
              size="sm"
              variant="secondary"
              confirmMessage={
                isOwn
                  ? 'Withdraw your request? It is closed without giving you any access.'
                  : 'Decline this request? It is closed without giving any access.'
              }
            >
              {isOwn ? 'Withdraw' : 'Decline'}
            </ConfirmButton>
          </ActionForm>
        )}
        {st === 'active' && (
          <ActionForm action={revokeGrant}>
            <input type="hidden" name="id" value={g.id} />
            <ConfirmButton
              size="sm"
              confirmMessage="Revoke this access grant? The grantee loses access immediately."
            >
              Revoke
            </ConfirmButton>
          </ActionForm>
        )}
      </div>
    </Card>
  );
}

export default async function AccessGrantsPage() {
  const { user } = await requireOrgAdmin();

  const grants = await listAccessGrants();
  const parties = await describeAccessGrants(grants);

  const pending = grants.filter((g) => status(g) === 'pending');
  const rest = grants.filter((g) => status(g) !== 'pending');
  // Your own requests are never yours to approve, so the bulk button must not
  // count or submit them.
  const approvable = pending.filter((g) => g.granteeUserId !== user.id);
  const card = (g: Grant) => (
    <GrantCard key={g.id} g={g} isOwn={g.granteeUserId === user.id} parties={parties.get(g.id)} />
  );

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Access grants"
        description="Time-boxed, audited transcript access. Approve a request to grant access for a bounded window; revoke any time. The viewed user sees every grant in their audit feed."
        action={
          <ButtonLink size="sm" href="/admin/access-grants/new">
            New request
          </ButtonLink>
        }
      />

      <ActionNotices>
        <div className="space-y-6">
          {/* Needs attention: pending requests awaiting approval (R8). */}
          <section className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-sm font-medium text-text">
                Needs attention
                <span className="ml-2 rounded-full bg-surface-2 px-2 py-0.5 text-xs text-text-2">
                  {pending.length} pending
                </span>
              </h2>
              {approvable.length > 0 && (
                <ActionForm
                  action={approveAllPending}
                  className="inline-flex flex-wrap items-center gap-2"
                >
                  {approvable.map((g) => (
                    <input key={g.id} type="hidden" name="id" value={g.id} />
                  ))}
                  <HoursInput id="bulk-hours" />
                  {/* Secondary, not the accent: a bulk approve should not outweigh
                  the per-row approvals it stands next to. */}
                  <ApproveAllButton
                    defaultHours={DEFAULT_GRANT_HOURS}
                    requests={approvable.map((g) => requestLine(g, parties.get(g.id)))}
                  />
                  <span className="text-xs text-text-3">Default {DEFAULT_GRANT_HOURS}h</span>
                </ActionForm>
              )}
            </div>
            {pending.length === 0 ? (
              <p className="text-sm text-text-3">No requests awaiting approval.</p>
            ) : (
              <div className="space-y-3">{pending.map(card)}</div>
            )}
          </section>

          {/* All other grants. */}
          <section className="space-y-3">
            <h2 className="text-sm font-medium text-text">Decided grants (latest 100)</h2>
            {rest.length === 0 ? (
              <p className="text-sm text-text-3">No active or past grants.</p>
            ) : (
              <div className="space-y-3">{rest.map(card)}</div>
            )}
          </section>
        </div>
      </ActionNotices>
    </div>
  );
}
