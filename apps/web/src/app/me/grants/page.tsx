import { personLabel } from '@ai-agents-observability/access';
import { grantReason } from '@ai-agents-observability/actions';
import {
  getSharingOverview,
  type SharingGrant,
} from '@ai-agents-observability/queries/page-queries/me';
import { agentDisplayName } from '@ai-agents-observability/schemas';
import Link from 'next/link';
import type { ReactNode } from 'react';
import {
  Badge,
  type BadgeTone,
  ButtonLink,
  Card,
  EmptyState,
  PageHeader,
  SectionHeader,
} from '@/components/ui';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import { type GrantStatus, grantStatus, isGrantExpiringSoon } from '@/lib/grant-policy';
import '@/lib/queries-config';
import { canRequestGrants, isOrgAdmin } from '@/lib/roles';

export const metadata = { title: 'Sharing and access · My agents' };

export const dynamic = 'force-dynamic';

const STATUS_TONE: Record<GrantStatus, BadgeTone> = {
  active: 'good',
  declined: 'crit',
  expired: 'neutral',
  pending: 'warn',
  revoked: 'crit',
};

const LINK = 'text-accent underline underline-offset-2';

function sessionText(g: SharingGrant): string {
  const s = g.parties.session;
  return s
    ? [
        `${fmtDateTime(s.startedAt)} UTC`,
        agentDisplayName(s.agentType),
        ...(s.repo ? [s.repo] : []),
      ].join(' · ')
    : 'a session that no longer exists';
}

/** When the access started and stopped, or will stop. */
function period(g: SharingGrant): string {
  if (!g.grantedAt) {
    return `Asked for on ${fmtDateTime(g.requestedAt)} UTC`;
  }
  const from = `From ${fmtDateTime(g.grantedAt)} UTC`;
  return g.revokedAt
    ? `${from}, ended early on ${fmtDateTime(g.revokedAt)} UTC`
    : `${from} until ${fmtDateTime(g.expiresAt)} UTC`;
}

function GrantCard({
  children,
  grant,
  showStatus = true,
  title,
}: {
  children?: ReactNode;
  grant: SharingGrant;
  showStatus?: boolean;
  title: ReactNode;
}) {
  const status = grantStatus(grant);
  return (
    <Card className="text-sm" contentClassName="space-y-1.5">
      <div className="flex flex-wrap items-center gap-2">
        {showStatus && <Badge tone={STATUS_TONE[status]}>{status}</Badge>}
        <span className="min-w-0 text-text [overflow-wrap:anywhere]">{title}</span>
        {status === 'active' && isGrantExpiringSoon(grant.expiresAt) && (
          <span className="rounded bg-warn-soft px-1.5 py-0.5 text-xs text-warn">
            expiring soon
          </span>
        )}
      </div>
      <p className="text-xs text-text-2">{period(grant)}</p>
      {children}
    </Card>
  );
}

function Section({
  children,
  description,
  empty,
  title,
}: {
  children: ReactNode[];
  description: ReactNode;
  empty: string;
  title: string;
}) {
  return (
    <section>
      <SectionHeader>{title}</SectionHeader>
      <p className="mb-3 text-sm text-text-2">{description}</p>
      {children.length === 0 ? (
        <EmptyState>{empty}</EmptyState>
      ) : (
        <div className="space-y-3">{children}</div>
      )}
    </section>
  );
}

/** What a requester asked for. The owner is named only once an administrator approved it. */
function requestTitle(g: SharingGrant): ReactNode {
  const active = grantStatus(g) === 'active';
  const owner = g.parties.owner ? personLabel(g.parties.owner) : null;
  if (g.scope === 'USER_SESSIONS') {
    const text = owner ? `All sessions of ${owner}` : 'All sessions of one person';
    return active && owner ? (
      <Link href={`/me/grants/${g.id}`} className={LINK}>
        {text}
      </Link>
    ) : (
      text
    );
  }
  const text = owner
    ? `Session of ${owner} · ${sessionText(g)}`
    : `Session ${g.targetSessionId ?? 'unknown'}`;
  return active && owner ? (
    <Link href={`/org/sessions/${g.targetSessionId}`} className={LINK}>
      {text}
    </Link>
  ) : (
    text
  );
}

export default async function GrantsPage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const { accessToMyData, myRequests, sharedByMe, sharedWithMe } = await getSharingOverview(
    user.id,
  );
  const canRequest = canRequestGrants(user.orgRole);

  return (
    <div className="space-y-8">
      <PageHeader
        title="Shared with me and access to my data"
        description="Sessions other people let you open, and who can open yours."
        {...(canRequest
          ? {
              action: (
                <ButtonLink size="sm" href="/me/grants/new">
                  Request access
                </ButtonLink>
              ),
            }
          : {})}
      />

      <Section
        title="Shared with me"
        description="Sessions a colleague shared with you, including the transcript."
        empty="Nobody is sharing a session with you right now."
      >
        {sharedWithMe.map((g) => (
          <GrantCard
            key={g.id}
            grant={g}
            showStatus={false}
            title={
              <Link href={`/org/sessions/${g.targetSessionId}`} className={LINK}>
                Session of {personLabel(g.parties.owner ?? {})} · {sessionText(g)}
              </Link>
            }
          />
        ))}
      </Section>

      {(canRequest || myRequests.length > 0) && (
        <Section
          title="Access I asked for"
          description={
            isOrgAdmin(user.orgRole)
              ? 'As an org admin you can already open individual sessions. Another admin decides on your requests.'
              : 'An org admin decides on each request. The person whose data it is can see access you were given.'
          }
          empty="You have not asked for access yet."
        >
          {myRequests.map((g) => (
            <GrantCard key={g.id} grant={g} title={requestTitle(g)}>
              <p className="text-xs text-text-3 [overflow-wrap:anywhere]">
                Reason: {g.justification}
              </p>
            </GrantCard>
          ))}
        </Section>
      )}

      <Section
        title="Shared by me"
        description="Your sessions that colleagues can open. To copy its link or stop sharing it, open it and use Share."
        empty="You are not sharing any session."
      >
        {sharedByMe.map((g) => (
          <GrantCard
            key={g.id}
            grant={g}
            showStatus={false}
            title={
              <>
                {personLabel(g.parties.requester ?? {})} can open{' '}
                <Link href={`/me/sessions/${g.targetSessionId}`} className={LINK}>
                  {sessionText(g)}
                </Link>
              </>
            }
          />
        ))}
      </Section>

      <Section
        title="Access to my data"
        description={
          <>
            Investigation access an org admin approved. You can see it here but not end it: ask the
            admin who approved it. What was opened is in your{' '}
            <Link href="/me/settings/audit" className={LINK}>
              audit log
            </Link>
            .
          </>
        }
        empty="Nobody has been given investigation access to your sessions."
      >
        {accessToMyData.map((g) => (
          <GrantCard
            key={g.id}
            grant={g}
            title={
              <>
                {personLabel(g.parties.requester ?? {})}:{' '}
                {g.scope === 'USER_SESSIONS' ? (
                  'all your sessions'
                ) : (
                  <Link href={`/me/sessions/${g.targetSessionId}`} className={LINK}>
                    {sessionText(g)}
                  </Link>
                )}
              </>
            }
          >
            <p className="text-xs text-text-3 [overflow-wrap:anywhere]">
              Reason: {grantReason(g.justification)}
            </p>
            <p className="text-xs text-text-3">
              Approved by{' '}
              {g.parties.approver ? personLabel(g.parties.approver) : 'a deleted account'}
            </p>
          </GrantCard>
        ))}
      </Section>
    </div>
  );
}
