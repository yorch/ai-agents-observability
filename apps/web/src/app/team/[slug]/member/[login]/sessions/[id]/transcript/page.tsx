import { agentDisplayName } from '@ai-agents-observability/schemas';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { TranscriptPanel } from '@/components/me/TranscriptPanel';
import { EmptyState } from '@/components/ui';
import { fmtDateTime } from '@/lib/fmt';
import { paramPart, sessionRef, teamTitle } from '@/lib/page-title';
import { getTeamRole, isLeadOrAbove, requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { getSession } from '@/lib/sessions-queries';
import { teamApiHref, teamHref } from '@/lib/team-path';
import { getMemberForTeam } from '@/lib/team-queries';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; login: string; id: string }>;
}) {
  return teamTitle(
    params,
    `Transcript ${await sessionRef(params)}`,
    await paramPart(params, 'login'),
  );
}

export const dynamic = 'force-dynamic';

type PageParams = { id: string; login: string; slug: string };

export default async function TeamMemberTranscriptPage({
  params,
}: {
  params: Promise<PageParams>;
}) {
  const { id, login, slug } = await pageParams(params);
  const { teamId, user } = await requireTeamLead(slug);

  // Member transcripts are for the team's own leads: the API route has no org-admin bypass. An
  // admin reads them on the org path, which has its own justification and audit rules.
  const role = await getTeamRole(user.id, teamId);
  if (!role || !isLeadOrAbove(role)) {
    redirect(`/org/sessions/${id}/transcript`);
  }

  const member = await getMemberForTeam(teamId, login);
  if (!member?.canViewStats) {
    notFound();
  }

  const session = await getSession(member.userId, id);
  if (!session) {
    notFound();
  }

  if (!member.canViewTranscripts) {
    return (
      <div className="space-y-6">
        <div className="flex items-center gap-3">
          <Link
            href={teamHref(slug, 'member', login, 'sessions', id)}
            className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
          >
            <ArrowLeftIcon /> Session
          </Link>
        </div>
        <h1 className="font-display text-2xl font-semibold tracking-tight text-text">Transcript</h1>
        <EmptyState>This member has not shared transcripts with the team.</EmptyState>
      </div>
    );
  }

  // The API route below is the single audit point for transcript content.
  const apiUrl = teamApiHref(slug, 'member', login, 'transcripts', id);

  return (
    <TranscriptPanel
      apiUrl={apiUrl}
      backHref={teamHref(slug, 'member', login, 'sessions', id)}
      hasTranscript={Boolean(session.transcriptS3Key)}
      labels={{
        assistant: agentDisplayName(session.agentType),
        user: member.displayName ?? `@${login}`,
      }}
      sessionId={id}
      subtitle={`${session.repoName ?? 'Unknown repo'} · ${fmtDateTime(session.startedAt)} UTC`}
    />
  );
}
