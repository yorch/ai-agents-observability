import type { OrgRole as OrgRoleT, TeamRole as TeamRoleT } from '@ai-agents-observability/db';

/** The two policy switches from `ActionCtx.policy` these decisions read. */
export type RoleChangePolicy = {
  allowOrgAdminPromotion: boolean;
  allowSelfRoleChange: boolean;
};

export type RoleChangeDenied =
  | 'self_role_change'
  | 'admin_promotion_not_allowed'
  | 'admin_target_not_allowed'
  | 'invalid_role';

export type RoleChangeDecision = { ok: true } | { ok: false; reason: RoleChangeDenied };

export const ASSIGNABLE_ORG_ROLES: ReadonlySet<OrgRoleT> = new Set<OrgRoleT>([
  'MEMBER',
  'VIEWER_AGGREGATE',
  'INVESTIGATOR',
  'ORG_ADMIN',
]);

/** MAINTAINER is not assignable: it comes from GitHub sync. */
export const ASSIGNABLE_TEAM_ROLES: ReadonlySet<TeamRoleT> = new Set<TeamRoleT>([
  'MEMBER',
  'LEAD',
] as TeamRoleT[]);

/**
 * Org-role change.
 * - `allowOrgAdminPromotion: false` (mcp): cannot set ORG_ADMIN and cannot change
 *   the role of a user who is currently ORG_ADMIN (F16) — changing who holds the
 *   top role stays a human web action.
 * - `allowSelfRoleChange: false`: the actor may not change their own org role.
 *   Re-asserting the role they already hold is a no-op, not a change.
 * The last-admin guard is NOT here: it needs row locks inside the write
 * transaction (M10a).
 */
export function decideOrgRoleChange(
  policy: RoleChangePolicy,
  c: {
    actorUserId: string;
    newRole: OrgRoleT;
    targetCurrentRole?: OrgRoleT | undefined;
    targetUserId: string;
  },
): RoleChangeDecision {
  if (!ASSIGNABLE_ORG_ROLES.has(c.newRole)) {
    return { ok: false, reason: 'invalid_role' };
  }
  const isSelf = c.actorUserId === c.targetUserId;
  if (isSelf && !policy.allowSelfRoleChange && c.newRole !== c.targetCurrentRole) {
    return { ok: false, reason: 'self_role_change' };
  }
  if (!policy.allowOrgAdminPromotion) {
    if (c.newRole === 'ORG_ADMIN' && c.targetCurrentRole !== 'ORG_ADMIN') {
      return { ok: false, reason: 'admin_promotion_not_allowed' };
    }
    if (c.targetCurrentRole === 'ORG_ADMIN' && c.newRole !== 'ORG_ADMIN') {
      return { ok: false, reason: 'admin_target_not_allowed' };
    }
  }
  return { ok: true };
}

/**
 * Team-role change (F15). With `allowSelfRoleChange: false` an admin cannot make
 * themself LEAD of a team and read its members' transcripts as an ordinary lead.
 * Unlike the org rule there is no no-op exemption: any self change is refused.
 */
export function decideTeamRoleChange(
  policy: Pick<RoleChangePolicy, 'allowSelfRoleChange'>,
  c: { actorUserId: string; newRole: TeamRoleT; targetUserId: string },
): RoleChangeDecision {
  if (!ASSIGNABLE_TEAM_ROLES.has(c.newRole)) {
    return { ok: false, reason: 'invalid_role' };
  }
  if (c.actorUserId === c.targetUserId && !policy.allowSelfRoleChange) {
    return { ok: false, reason: 'self_role_change' };
  }
  return { ok: true };
}
