import {
  listActiveTeamMemberships,
  listTeamsWithMemberCounts,
} from '@ai-agents-observability/queries/page-queries/org';
import Link from 'next/link';
import { railTeams } from '@/components/shell/rail-teams';
import { Card, EmptyState, PageHeader } from '@/components/ui';
import '@/lib/queries-config';
import { isOrgAdmin, requireOrgViewer } from '@/lib/roles';
import { teamHref } from '@/lib/team-path';

export const metadata = { title: 'Teams · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgTeamsPage() {
  const { orgRole, user } = await requireOrgViewer();

  const [teams, memberships] = await Promise.all([
    listTeamsWithMemberCounts(),
    listActiveTeamMemberships(user.id),
  ]);
  // Team pages need a lead role or org admin. Link only the ones this viewer can
  // open: an aggregate viewer clicking any other card gets a 404.
  const openable = new Set(
    railTeams(memberships, isOrgAdmin(orgRole) ? teams : []).map((t) => t.githubSlug),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description={`${teams.length} ${teams.length === 1 ? 'team' : 'teams'} in this organization`}
        title="Teams"
      />

      {teams.length === 0 ? (
        <EmptyState>No teams configured yet</EmptyState>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {teams.map((team) => {
            const summary = (
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="font-medium text-text [overflow-wrap:anywhere]">{team.name}</p>
                  <p className="mt-0.5 text-xs text-text-3">@{team.githubSlug}</p>
                </div>
                <span className="shrink-0 rounded bg-surface-2 px-2 py-0.5 text-xs font-mono text-text-2">
                  {team._count.members} member{team._count.members !== 1 ? 's' : ''}
                </span>
              </div>
            );
            return openable.has(team.githubSlug) ? (
              <Link
                key={team.id}
                href={teamHref(team.githubSlug)}
                className="rounded-lg border border-border bg-surface p-4 transition-colors hover:border-border-strong hover:bg-surface-2"
              >
                {summary}
              </Link>
            ) : (
              <Card key={team.id}>{summary}</Card>
            );
          })}
        </div>
      )}
    </div>
  );
}
