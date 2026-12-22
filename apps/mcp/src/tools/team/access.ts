import {
  allow,
  type Decision,
  deny,
  resolveTeamAccess,
  type TeamAccess,
  type TeamNeed,
} from '@ai-agents-observability/access';

import {
  getMemberForTeam,
  getMemberForTeamByUserId,
  type MemberProfile,
} from '@ai-agents-observability/queries/team-queries';
import { isUuid } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../registry';

/**
 * The web guard for a team tool, as an MCP `resolveAccess`: `lead` (active
 * LEAD/MAINTAINER, or ORG_ADMIN through the bypass, reported as `path: 'admin_bypass'`)
 * or `lead_strict` (no bypass). A missing team and a forbidden one are both `not_found`,
 * so the existence of a team never leaks.
 *
 * The pipeline reads the decision's `path`: for the "ind" tools it then also requires the
 * `adminBypassScopes` (`org:sessions`) when the path is `admin_bypass` (design 4.2, F17).
 */
export function teamAccessFor(need: Extract<TeamNeed, 'lead' | 'lead_strict'>) {
  return (ctx: ToolCtx, input: { team: string }): Promise<Decision<TeamAccess>> =>
    resolveTeamAccess(ctx.db, ctx.principal, input.team, need);
}

/**
 * An active member of the team, named by user id or GitHub login. Accounts that sign in with
 * a password have no login. The id is tried first, so a login that looks like someone's id
 * can never stand in for that person.
 */
export async function findTeamMember(teamId: string, key: string): Promise<MemberProfile | null> {
  const byId = isUuid(key) ? await getMemberForTeamByUserId(teamId, key) : null;
  return byId ?? getMemberForTeam(teamId, key);
}

export type LeadTeam = {
  name: string;
  role: 'MEMBER' | 'LEAD' | 'MAINTAINER' | null;
  slug: string;
};

/** `team_list`: the teams the caller leads, or every team for an ORG_ADMIN. */
export async function resolveLeadTeams(ctx: ToolCtx): Promise<Decision<{ teams: LeadTeam[] }>> {
  const { orgRole, userId } = ctx.principal;
  const memberships = await ctx.db.teamMember.findMany({
    select: { roleInTeam: true, team: { select: { githubSlug: true, name: true } } },
    where: { leftAt: null, userId },
  });
  const led = memberships.filter((m) => m.roleInTeam === 'LEAD' || m.roleInTeam === 'MAINTAINER');
  if (orgRole === 'ORG_ADMIN') {
    const all = await ctx.db.team.findMany({
      orderBy: { name: 'asc' },
      select: { githubSlug: true, name: true },
      take: 500,
    });
    const roleBySlug = new Map(memberships.map((m) => [m.team.githubSlug, m.roleInTeam]));
    return allow(
      {
        teams: all.map((t) => ({
          name: t.name,
          role: (roleBySlug.get(t.githubSlug) as LeadTeam['role']) ?? null,
          slug: t.githubSlug,
        })),
      },
      'self',
    );
  }
  if (led.length === 0) {
    return deny('forbidden');
  }
  return allow(
    {
      teams: led
        .map((m) => ({
          name: m.team.name,
          role: m.roleInTeam as LeadTeam['role'],
          slug: m.team.githubSlug,
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    },
    'self',
  );
}
