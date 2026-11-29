import {
  auditInTx,
  canRequestGrants,
  decideOrgRoleChange,
  decideTeamRoleChange,
  isOrgAdmin,
  type OrgRoleNeed,
  type RoleChangeDenied,
} from '@ai-agents-observability/access';
import type { OrgRole, TeamRole } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import {
  ActionFailure,
  type ActionOutcome,
  actionFail,
  actionOk,
  outcomeFromThrown,
} from './errors';

/** The Prisma client handed to a `$transaction` callback. */
export type { Tx } from './live-admin';

import type { Tx } from './live-admin';

type LiveRow = { orgRole: OrgRole; deactivatedAt: Date | null };

const ROLE_OK: Record<OrgRoleNeed | 'any', (role: OrgRole) => boolean> = {
  admin: isOrgAdmin,
  any: () => true,
  grant_requester: canRequestGrants,
  viewer: (role) => role !== 'MEMBER',
};

/**
 * F8: re-read the actor's role INSIDE the write transaction, under `FOR SHARE`,
 * so a demotion or deactivation that lands while a form (or an mcp elicitation)
 * was open cannot be outrun. Throws `ActionFailure('forbidden')` (rolling the
 * transaction back) when the actor no longer qualifies. Returns the live role.
 */
export async function lockActor(
  tx: Tx,
  ctx: Pick<ActionCtx, 'actor'>,
  need: OrgRoleNeed | 'any',
): Promise<OrgRole> {
  const rows = await tx.$queryRaw<LiveRow[]>`
    SELECT org_role AS "orgRole", deactivated_at AS "deactivatedAt"
    FROM users WHERE id = ${ctx.actor.userId}::uuid FOR SHARE`;
  const row = rows[0];
  if (!row || row.deactivatedAt !== null || !ROLE_OK[need](row.orgRole)) {
    throw new ActionFailure('forbidden', 'Not permitted.');
  }
  return row.orgRole;
}

/** Runs `fn` in a transaction; an `ActionFailure` thrown inside rolls back and becomes an outcome. */
export async function inTransaction<T>(
  ctx: Pick<ActionCtx, 'db'>,
  fn: (tx: Tx) => Promise<ActionOutcome<T>>,
): Promise<ActionOutcome<T>> {
  try {
    return await ctx.db.$transaction((tx) => fn(tx));
  } catch (err) {
    return outcomeFromThrown(err);
  }
}

const ORG_ROLE_DENIAL: Record<
  RoleChangeDenied,
  { code: 'invalid_input' | 'self_action_refused' | 'policy_denied'; message: string }
> = {
  admin_promotion_not_allowed: {
    code: 'policy_denied',
    message: 'Granting the org admin role is not allowed from this channel — use the web UI.',
  },
  admin_target_not_allowed: {
    code: 'policy_denied',
    message: "Changing an org admin's role is not allowed from this channel — use the web UI.",
  },
  invalid_role: { code: 'invalid_input', message: 'Choose a valid role.' },
  self_role_change: {
    code: 'self_action_refused',
    message: "You can't remove your own admin role — ask another admin.",
  },
};

export type SetOrgRoleInput = { userId: string; role: OrgRole };

/**
 * Set a user's org role. Under one transaction: lock every active org admin
 * (`FOR UPDATE`, ordered by id so concurrent callers cannot deadlock), confirm
 * the actor is still one, apply the policy decision, refuse to leave zero admins
 * (F16, both channels), write, audit.
 */
export async function setOrgRole(
  ctx: ActionCtx,
  input: SetOrgRoleInput,
): Promise<ActionOutcome<{ role: OrgRole }>> {
  if (!input.userId) {
    return actionFail('invalid_input', 'Choose a valid role.');
  }
  return inTransaction(ctx, async (tx) => {
    const admins = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM users
      WHERE org_role = 'ORG_ADMIN' AND deactivated_at IS NULL
      ORDER BY id FOR UPDATE`;
    // The actor's LIVE role: they must be a locked, active admin.
    if (!admins.some((a) => a.id === ctx.actor.userId)) {
      throw new ActionFailure('forbidden', 'Not permitted.');
    }

    const targets = await tx.$queryRaw<{ orgRole: OrgRole }[]>`
      SELECT org_role AS "orgRole" FROM users WHERE id = ${input.userId}::uuid FOR UPDATE`;
    const target = targets[0];

    const decision = decideOrgRoleChange(ctx.policy, {
      actorUserId: ctx.actor.userId,
      newRole: input.role,
      targetCurrentRole: target?.orgRole,
      targetUserId: input.userId,
    });
    if (!decision.ok) {
      const d = ORG_ROLE_DENIAL[decision.reason];
      return actionFail(d.code, d.message);
    }
    if (!target) {
      return actionFail('conflict', 'User not found — refresh and try again.');
    }

    if (
      target.orgRole === 'ORG_ADMIN' &&
      input.role !== 'ORG_ADMIN' &&
      admins.filter((a) => a.id !== input.userId).length === 0
    ) {
      return actionFail('last_admin', "You can't remove the last org admin.");
    }

    await tx.user.update({ data: { orgRole: input.role }, where: { id: input.userId } });
    await auditInTx(
      tx,
      {
        action: 'ROLE_GRANT',
        actorUserId: ctx.actor.userId,
        justification: `Set org role to ${input.role}`,
        targetUserId: input.userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ role: input.role });
  });
}

export type SetTeamRoleInput = { teamId: string; userId: string; role: TeamRole };

/** Set an active team member's role (MEMBER or LEAD). Self changes are refused by policy (F15). */
export async function setTeamRole(
  ctx: ActionCtx,
  input: SetTeamRoleInput,
): Promise<ActionOutcome<{ role: TeamRole }>> {
  if (!input.teamId || !input.userId) {
    return actionFail('invalid_input', 'Missing member or role.');
  }
  const decision = decideTeamRoleChange(ctx.policy, {
    actorUserId: ctx.actor.userId,
    newRole: input.role,
    targetUserId: input.userId,
  });
  if (!decision.ok && decision.reason === 'invalid_role') {
    return actionFail('invalid_input', 'Missing member or role.');
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    if (!decision.ok) {
      return actionFail(
        'self_action_refused',
        "You can't change your own team role — ask another admin.",
      );
    }
    // `leftAt: null` matches the page (active members only); updateMany so a
    // removed row is a no-op, not a thrown P2025.
    const { count } = await tx.teamMember.updateMany({
      data: { roleInTeam: input.role },
      where: { leftAt: null, teamId: input.teamId, userId: input.userId },
    });
    if (count === 0) {
      return actionFail('conflict', 'Active member not found — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: 'ROLE_GRANT',
        actorUserId: ctx.actor.userId,
        justification: `Set team role to ${input.role}`,
        targetTeamId: input.teamId,
        targetUserId: input.userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ role: input.role });
  });
}
