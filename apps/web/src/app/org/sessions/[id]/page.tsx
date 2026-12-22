import { personLabel } from '@ai-agents-observability/access';
import { getGrantForSession } from '@ai-agents-observability/queries/page-queries/me';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { SessionDetailHeader } from '@/components/me/SessionDetailHeader';
import { SessionDetailTabs } from '@/components/me/SessionDetailTabs';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import '@/lib/queries-config';
import { sessionRef, titleFrom } from '@/lib/page-title';
import { canViewIndividuals, resolveOrgSessionAccess } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import type {
  ModelBreakdownRow,
  SessionSkillRow,
  SessionSubagentRow,
  SessionToolRow,
} from '@/lib/sessions-queries';
import {
  getSession,
  getSessionEvents,
  getSessionModelBreakdown,
  getSessionOrgContext,
  getSessionSkills,
  getSessionToolBreakdown,
} from '@/lib/sessions-queries';

export async function generateMetadata({ params }: { params: Promise<{ id: string }> }) {
  return titleFrom(`Session ${await sessionRef(params)}`, 'Org');
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string };
type SearchParams = { tab?: string };

export default async function OrgSessionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<SearchParams>;
}) {
  const { id } = await pageParams(params);
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const ctx = await getSessionOrgContext(id);
  if (!ctx) {
    notFound();
  }

  // org_admin (standing) OR investigator with an active grant (§8.4). Everyone
  // else 404s — viewer_aggregate must never reach an individual session.
  const access = await resolveOrgSessionAccess(user, {
    ownerUserId: ctx.ownerUserId,
    sessionId: id,
  });
  if (!access) {
    notFound();
  }

  // §8.3: every privileged view of another user's session is audited.
  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetSessionId: id,
    targetUserId: ctx.ownerUserId,
  });

  const { tab = 'timeline' } = await searchParams;

  const noTools = { subagents: [] as SessionSubagentRow[], tools: [] as SessionToolRow[] };
  const [session, modelBreakdown, sessionEvents, skillRows, toolBreakdown] = await Promise.all([
    getSession(ctx.ownerUserId, id),
    tab === 'models'
      ? getSessionModelBreakdown(ctx.ownerUserId, id)
      : Promise.resolve([] as ModelBreakdownRow[]),
    tab === 'timeline' ? getSessionEvents(ctx.ownerUserId, id) : Promise.resolve([]),
    tab === 'skills'
      ? getSessionSkills(ctx.ownerUserId, id)
      : Promise.resolve([] as SessionSkillRow[]),
    tab === 'tools' ? getSessionToolBreakdown(ctx.ownerUserId, id) : Promise.resolve(noTools),
  ]);
  if (!session) {
    notFound();
  }

  const owner = personLabel({ ...ctx, githubLogin: ctx.ownerLogin });
  const grant = await getGrantForSession(user.id, { ownerUserId: ctx.ownerUserId, sessionId: id });

  return (
    <div className="space-y-6">
      {/* Search and compare are for org admins; anyone else is here through a share or a grant. */}
      <div className="flex flex-wrap gap-4">
        {canViewIndividuals(user.orgRole) ? (
          <Link
            href="/org/search"
            className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
          >
            <ArrowLeftIcon /> Search
          </Link>
        ) : (
          <Link
            href={grant?.userWide ? `/me/grants/${grant.id}` : '/me/grants'}
            className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
          >
            <ArrowLeftIcon /> {grant?.userWide ? `Sessions of ${owner}` : 'Shared with me'}
          </Link>
        )}

        {/* The comparison view had no inbound link anywhere in the app; a session
            detail is the natural place to start one. */}
        {canViewIndividuals(user.orgRole) && (
          <Link
            href={`/org/sessions/compare?left=${id}`}
            className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
          >
            Compare with another session
          </Link>
        )}
      </div>

      {grant && (
        <p className="text-sm text-text-2">
          {grant.shared
            ? `${owner} shared this session with you until`
            : 'You can open this session because an org admin approved your request, until'}{' '}
          {fmtDateTime(grant.expiresAt)} UTC.
        </p>
      )}

      <SessionDetailHeader
        ownerLabel={owner}
        session={session}
        transcriptHref={session.transcriptS3Key ? `/org/sessions/${id}/transcript` : null}
        transcriptLabel={
          access === 'grant' || ctx.shareTranscriptsWithOrg
            ? 'View transcript'
            : 'Request transcript access'
        }
      />

      <SessionDetailTabs
        events={sessionEvents}
        modelBreakdown={modelBreakdown}
        session={session}
        skillRows={skillRows}
        subagentRows={toolBreakdown.subagents}
        tab={tab}
        toolRows={toolBreakdown.tools}
      />
    </div>
  );
}
