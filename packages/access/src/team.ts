import type { PrismaClient, TeamRole as TeamRoleT } from '@ai-agents-observability/db';
import type { AccessPath, Decision, Principal } from './principal';
import { allow, deny } from './principal';

export type TeamAccess = {
  role: TeamRoleT;
  teamId: string;
  teamName: string;
  teamSlug: string;
};

export const LEAD_ROLES: readonly TeamRoleT[] = ['LEAD', 'MAINTAINER'];

export function isLeadOrAbove(role: TeamRoleT): boolean {
  return LEAD_ROLES.includes(role);
}

/**
 * - `lead`: active LEAD/MAINTAINER, or ORG_ADMIN (requireTeamLead)
 * - `lead_strict`: active LEAD/MAINTAINER only; NO ORG_ADMIN bypass (member transcripts)
 * - `member`: any active member, or ORG_ADMIN (requireTeamMember)
 */
export type TeamNeed = 'lead' | 'lead_strict' | 'member';

type TeamDb = Pick<PrismaClient, 'team' | 'teamMember'>;

/** The caller's role in a team, or null when not an active member. Pure lookup. */
export async function getActiveTeamRole(
  db: Pick<PrismaClient, 'teamMember'>,
  userId: string,
  teamId: string,
): Promise<TeamRoleT | null> {
  const m = await db.teamMember.findUnique({
    select: { leftAt: true, roleInTeam: true },
    where: { teamId_userId: { teamId, userId } },
  });
  return m && !m.leftAt ? m.roleInTeam : null;
}

/**
 * Pure team-access decision. A missing team and an insufficient role are both
 * `not_found` (existence hiding). `path` is 'admin_bypass' only when the
 * ORG_ADMIN rule alone granted access; callers use it to gate individual-level
 * reads on a stronger scope.
 */
export async function resolveTeamAccess(
  db: TeamDb,
  p: Pick<Principal, 'orgRole' | 'userId'>,
  slug: string,
  need: TeamNeed,
): Promise<Decision<TeamAccess>> {
  const team = await db.team.findUnique({
    select: { githubSlug: true, id: true, name: true },
    where: { githubSlug: slug },
  });
  if (!team) {
    return deny('not_found');
  }
  const role = await getActiveTeamRole(db, p.userId, team.id);

  const roleOk = role !== null && (need === 'member' || isLeadOrAbove(role));
  const adminBypass = need !== 'lead_strict' && p.orgRole === 'ORG_ADMIN';
  if (!roleOk && !adminBypass) {
    return deny('not_found');
  }
  const path: AccessPath = roleOk ? 'member_lead' : 'admin_bypass';
  return allow(
    {
      role: role ?? 'LEAD',
      teamId: team.id,
      teamName: team.name,
      teamSlug: team.githubSlug,
    },
    path,
  );
}

/**
 * Member-transcript rule (`lead_strict` plus the member's own opt-in): the team
 * decision must be an allow that was NOT obtained through the admin bypass, and
 * the viewed member must have `shareTranscriptsWithTeam` (`canViewTranscripts`).
 * Anything else is `not_found`.
 */
export function decideMemberTranscriptAccess(
  team: Decision<TeamAccess>,
  member: { canViewTranscripts: boolean } | null,
): Decision<TeamAccess> {
  if (!team.ok) {
    return team;
  }
  if (team.path === 'admin_bypass' || !member?.canViewTranscripts) {
    return deny('not_found');
  }
  return team;
}
