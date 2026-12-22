import { personLabel } from '@ai-agents-observability/access';
import Link from 'next/link';
import { notFound } from 'next/navigation';
import { ArrowLeftIcon } from '@/components/icons';
import { SessionsTable } from '@/components/me/SessionsTable';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { paramPart, teamTitle } from '@/lib/page-title';
import { parsePageParam } from '@/lib/pagination';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { listSessions } from '@/lib/sessions-queries';
import { teamHref } from '@/lib/team-path';
import { getMemberForTeam } from '@/lib/team-queries';

export async function generateMetadata({
  params,
}: {
  params: Promise<{ slug: string; login: string }>;
}) {
  return teamTitle(params, await paramPart(params, 'login'));
}

export const dynamic = 'force-dynamic';

type SearchParams = { page?: string };

export default async function TeamMemberSessionsPage({
  params,
  searchParams,
}: {
  params: Promise<{ login: string; slug: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const { login, slug } = await pageParams(params);
  const { teamId, user } = await requireTeamLead(slug);

  const member = await getMemberForTeam(teamId, login);
  if (!member?.canViewStats) {
    notFound();
  }

  // P3-005: fire-and-forget audit — never throws, errors logged to stderr.
  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetUserId: member.userId,
  });

  const sp = await searchParams;
  const page = parsePageParam(sp.page);
  const { sessions, total } = await listSessions(member.userId, { page });

  const label = personLabel(member);
  const basePath = teamHref(slug, 'member', login, 'sessions');

  return (
    <div className="space-y-6">
      <div>
        <Link
          href={teamHref(slug, 'roster')}
          className="inline-flex items-center gap-1 text-sm text-text-2 hover:text-text"
        >
          <ArrowLeftIcon /> Roster
        </Link>
      </div>

      <div>
        <p className="text-xs text-text-3 uppercase tracking-wider mb-1">Team member</p>
        <h1 className="font-display text-2xl font-semibold tracking-tight text-text">{label}</h1>
        {member.displayName && member.displayName !== label && (
          <p className="text-xs text-text-3 mt-0.5">{member.displayName}</p>
        )}
        <p className="mt-1 text-sm text-text-2">{total} sessions (all time)</p>
      </div>

      <SessionsTable sessions={sessions} total={total} currentPage={page} basePath={basePath} />
    </div>
  );
}
