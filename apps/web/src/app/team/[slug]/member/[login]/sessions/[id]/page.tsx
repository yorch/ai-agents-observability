import { personLabel } from '@ai-agents-observability/access';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { SessionDetailHeader } from '@/components/me/SessionDetailHeader';
import { SessionDetailTabs } from '@/components/me/SessionDetailTabs';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { paramPart, sessionRef, teamTitle } from '@/lib/page-title';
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
  getSessionSkills,
  getSessionToolBreakdown,
} from '@/lib/sessions-queries';
import { teamHref } from '@/lib/team-path';
import { getMemberForTeam } from '@/lib/team-queries';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; login: string; id: string }>;
}) {
  return teamTitle(params, `Session ${await sessionRef(params)}`, await paramPart(params, 'login'));
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string; login: string; slug: string };
type SearchParams = { tab?: string };

export default async function TeamMemberSessionDetailPage({
  params,
  searchParams,
}: {
  params: Promise<PageParams>;
  searchParams: Promise<SearchParams>;
}) {
  const { id, login, slug } = await pageParams(params);
  const { teamId, user } = await requireTeamLead(slug);

  const member = await getMemberForTeam(teamId, login);
  if (!member?.canViewStats) {
    notFound();
  }

  const { tab = 'timeline' } = await searchParams;

  const noTools = { subagents: [] as SessionSubagentRow[], tools: [] as SessionToolRow[] };
  const [session, modelBreakdown, sessionEvents, skillRows, toolBreakdown] = await Promise.all([
    getSession(member.userId, id),
    tab === 'models'
      ? getSessionModelBreakdown(member.userId, id)
      : Promise.resolve([] as ModelBreakdownRow[]),
    tab === 'timeline' ? getSessionEvents(member.userId, id) : Promise.resolve([]),
    tab === 'skills'
      ? getSessionSkills(member.userId, id)
      : Promise.resolve([] as SessionSkillRow[]),
    tab === 'tools' ? getSessionToolBreakdown(member.userId, id) : Promise.resolve(noTools),
  ]);
  if (!session) {
    notFound();
  }

  // P3-005: fire-and-forget audit once the session is known to exist,
  // so a made-up id leaves no row.
  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetSessionId: id,
    targetUserId: member.userId,
  });

  // A lead who may not read the member's transcripts can still hold a share or a grant.
  const canReadTranscript = member.canViewTranscripts;
  const hasGrant =
    !canReadTranscript &&
    (await hasActiveGrant(getPrisma(), {
      granteeId: user.id,
      targetSessionId: id,
      targetUserId: member.userId,
    }));
  const label = personLabel(member);

  return (
    <div className="space-y-6">
      <Link
        href={teamHref(slug, 'member', login)}
        className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
      >
        <ArrowLeftIcon /> {label}
      </Link>

      <SessionDetailHeader
        ownerLabel={label}
        session={session}
        transcriptHref={
          session.transcriptS3Key
            ? canReadTranscript || !hasGrant
              ? teamHref(slug, 'member', login, 'sessions', id, 'transcript')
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
