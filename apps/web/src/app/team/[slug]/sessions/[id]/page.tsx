import { personLabel } from '@ai-agents-observability/access';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { SessionDetailHeader } from '@/components/me/SessionDetailHeader';
import { SessionDetailTabs } from '@/components/me/SessionDetailTabs';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { sessionRef, teamTitle } from '@/lib/page-title';
import { getPrisma } from '@/lib/prisma';
import { hasActiveGrant, requireTeamLead } from '@/lib/roles';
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
import { teamHref } from '@/lib/team-path';
import { getMemberForTeamByUserId, resolveTeamVisibility } from '@/lib/team-queries';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; id: string }>;
}) {
  return teamTitle(params, `Session ${await sessionRef(params)}`);
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string; slug: string };
type SearchParams = { tab?: string };

export default async function TeamSessionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<SearchParams>;
}) {
  const { id, slug } = await pageParams(params);
  const { teamId, user } = await requireTeamLead(slug);

  const ctx = await getSessionOrgContext(id);
  if (!ctx) {
    notFound();
  }

  const { visibleIds } = await resolveTeamVisibility(teamId);
  if (!visibleIds.includes(ctx.ownerUserId)) {
    notFound();
  }

  const member = await getMemberForTeamByUserId(teamId, ctx.ownerUserId);
  if (!member) {
    notFound();
  }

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

  // A lead who may not read the member's transcripts can still hold a share or a grant.
  const canReadTranscript = member.canViewTranscripts;
  const hasGrant =
    !canReadTranscript &&
    (await hasActiveGrant(getPrisma(), {
      granteeId: user.id,
      targetSessionId: id,
      targetUserId: member.userId,
    }));

  return (
    <div className="space-y-6">
      <Link
        href={teamHref(slug, 'sessions')}
        className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
      >
        <ArrowLeftIcon /> Sessions
      </Link>

      <SessionDetailHeader
        ownerLabel={personLabel(member)}
        session={session}
        transcriptHref={
          session.transcriptS3Key
            ? canReadTranscript || !hasGrant
              ? teamHref(
                  slug,
                  'member',
                  member.githubLogin ?? member.userId,
                  'sessions',
                  id,
                  'transcript',
                )
              : `/org/sessions/${id}/transcript`
            : null
        }
        transcriptLabel={
          canReadTranscript || hasGrant ? 'View transcript' : 'Transcript not shared'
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
