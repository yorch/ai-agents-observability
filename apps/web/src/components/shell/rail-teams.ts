import { isLeadOrAbove } from '@ai-agents-observability/access';
import type { TeamRole } from '@ai-agents-observability/db';

export type RailTeam = { githubSlug: string; name: string };

/** Lower sorts first: the team a viewer leads is their home team. */
const ROLE_RANK: Partial<Record<TeamRole, number>> = { LEAD: 0, MAINTAINER: 1 };

/**
 * The teams the rail and the command palette may link to: only ones whose pages
 * the viewer can open. Every `/team/[slug]` page needs LEAD or MAINTAINER (an
 * org admin may open any team, and passes the full list as `adminTeams`), so a
 * plain membership is not enough to list a team.
 *
 * The viewer's own teams come first, leads before maintainers, because the
 * rail's TEAM segment opens `teams[0]` until a team has been visited.
 */
export function railTeams(
  memberships: { roleInTeam: TeamRole; team: RailTeam }[],
  adminTeams: RailTeam[],
): RailTeam[] {
  const led = memberships
    .filter((m) => isLeadOrAbove(m.roleInTeam))
    .sort(
      (a, b) =>
        (ROLE_RANK[a.roleInTeam] ?? 9) - (ROLE_RANK[b.roleInTeam] ?? 9) ||
        a.team.name.localeCompare(b.team.name),
    )
    .map((m) => m.team);
  const ledSlugs = new Set(led.map((t) => t.githubSlug));
  return [...led, ...adminTeams.filter((t) => !ledSlugs.has(t.githubSlug))];
}

/**
 * The team the TEAM segment opens from outside team pages: the one last looked
 * at, while the viewer can still open it, else their own first team.
 */
export function homeTeam(teams: RailTeam[], last: string | null): string | null {
  return teams.find((t) => t.githubSlug === last)?.githubSlug ?? teams[0]?.githubSlug ?? null;
}
