import {
  auditInTx,
  canRequestGrants,
  decideOrgRoleChange,
  decideTeamRoleChange,
  isOrgAdmin,
  type OrgRoleNeed,
  type RoleChangeDenied,
} from '@ai-agents-observability/access';
import type { OrgRole, PrismaClient, TeamRole } from '@ai-agents-observability/db';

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
 * F8: re-read the actor's role INSIDE the write transaction, under
 * `FOR NO KEY UPDATE`, so a demotion or deactivation that lands while a form (or
 * an mcp elicitation) was open cannot be outrun. Throws
 * `ActionFailure('forbidden')` (rolling the transaction back) when the actor no
 * longer qualifies. Returns the live role.
 *
 * Why NO KEY UPDATE and not SHARE (REVIEW-db B2): a write transaction that takes
 * `FOR SHARE` on the actor row and later updates that same row (or locks it
 * `FOR NO KEY UPDATE` via {@link lockActiveAdmins}) is a lock UPGRADE, and two
 * such transactions deadlock deterministically (4 parallel `updateProfile` calls by
 * one user: 60 of 80 died with 40P01). Taking the strongest mode the transaction
 * will need ONCE, first, makes same-user writes queue instead. It is compatible
 * with the `FOR KEY SHARE` that audit/grant foreign-key inserts take on `users`.
 * It is re-entrant, so a caller that already holds the row (the MCP pipeline's
 * `assertLiveInTx`) pays nothing.
 */
export async function lockActor(
  tx: Tx,
  ctx: Pick<ActionCtx, 'actor'>,
  need: OrgRoleNeed | 'any',
): Promise<OrgRole> {
  const rows = await tx.$queryRaw<LiveRow[]>`
    SELECT org_role AS "orgRole", deactivated_at AS "deactivatedAt"
    FROM users WHERE id = ${ctx.actor.userId}::uuid FOR NO KEY UPDATE`;
  const row = rows[0];
  if (!row || row.deactivatedAt !== null || !ROLE_OK[need](row.orgRole)) {
    throw new ActionFailure('forbidden', 'Not permitted.');
  }
  return row.orgRole;
}

/**
 * True for a Postgres deadlock (40P01), serialization failure (40001) or Prisma's
 * write-conflict code (P2034): the whole interactive transaction was rolled back
 * and is safe to run again.
 */
export function isRetryableTxError(err: unknown): boolean {
  const e = err as {
    code?: unknown;
    meta?: { code?: unknown; message?: unknown };
    message?: unknown;
  };
  if (e?.code === 'P2034' || e?.code === '40P01' || e?.code === '40001') {
    return true;
  }
  const pg = e?.meta?.code;
  if (pg === '40P01' || pg === '40001') {
    return true;
  }
  const text = `${String(e?.message ?? '')} ${String(e?.meta?.message ?? '')}`;
  return /deadlock detected/i.test(text);
}

/**
 * Backstop for B2: run an interactive transaction, retrying the WHOLE thing once if
 * it lost a deadlock / serialization race. Consistent lock ordering is the fix; this
 * only keeps a residual lost race from surfacing as a 500.
 */
export async function withTxRetry<T>(run: () => Promise<T>, db?: unknown): Promise<T> {
  try {
    return await run();
  } catch (err) {
    // A JOINED transaction (apps/mcp `joinTransaction`) is already aborted after a 40P01:
    // re-running inside it fails with 25P02, which is not retryable and would mask the
    // original error. Only the OUTER owner of the transaction may retry (REVIEW-final N6).
    if (!isRetryableTxError(err) || isJoinedTx(db)) {
      throw err;
    }
    return run();
  }
}

/** Marker a joined transaction handle answers `true` to; see {@link withTxRetry}. */
export const JOINED_TX = Symbol.for('ai-agents-observability.joinedTx');

function isJoinedTx(db: unknown): boolean {
  return (
    db !== null && typeof db === 'object' && (db as Record<symbol, unknown>)[JOINED_TX] === true
  );
}

/** Runs `fn` in a transaction; an `ActionFailure` thrown inside rolls back and becomes an outcome. */
export async function inTransaction<T>(
  ctx: Pick<ActionCtx, 'db'>,
  fn: (tx: Tx) => Promise<ActionOutcome<T>>,
): Promise<ActionOutcome<T>> {
  try {
    return await withTxRetry(() => ctx.db.$transaction((tx) => fn(tx)), ctx.db);
  } catch (err) {
    return outcomeFromThrown(err);
  }
}

/**
 * F7: a "me" write. Same shape as {@link inTransaction}, but the first statement
 * is the locked live-actor check (`lockActor(..., 'any')`: active, not
 * deactivated, `FOR NO KEY UPDATE`), so a deactivation that commits mid-request cannot
 * be outrun. `db` is explicit because some writes use the all-runs client.
 */
export async function liveTx<T>(
  db: PrismaClient,
  ctx: Pick<ActionCtx, 'actor'>,
  fn: (tx: Tx) => Promise<ActionOutcome<T>>,
  options?: { timeoutMs?: number },
): Promise<ActionOutcome<T>> {
  try {
    return await withTxRetry(
      () =>
        db.$transaction(
          async (tx) => {
            await lockActor(tx, ctx, 'any');
            return fn(tx);
          },
          options?.timeoutMs ? { timeout: options.timeoutMs } : undefined,
        ),
      db,
    );
  } catch (err) {
    return outcomeFromThrown(err);
  }
}

/**
 * Locks every active org admin row, ordered by id so concurrent callers take the
 * locks in one order. `FOR NO KEY UPDATE` (F3), not `FOR UPDATE`: it still
 * serialises concurrent demotions (conflicts with itself and with `FOR SHARE`)
 * but is compatible with the `FOR KEY SHARE` that foreign-key checks from audit
 * and grant inserts take on `users`, so those cannot deadlock against it.
 */
export async function lockActiveAdmins(tx: Tx): Promise<{ id: string }[]> {
  return tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM users
    WHERE org_role = 'ORG_ADMIN' AND deactivated_at IS NULL
    ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * F4: the last-admin guard. True when removing `targetUserId` from the locked
 * active-admin set would leave zero admins. Use it on EVERY path that stops a
 * user being an active admin: a role demotion (`setOrgRole`), account erasure
 * (`requestAccountDeletion` and the ingest `run-deletions` job), and any future
 * deactivation write, which must call `lockActiveAdmins` then this, in its own
 * transaction.
 */
export function wouldOrphanAdmins(
  admins: readonly { id: string }[],
  targetUserId: string,
): boolean {
  return admins.filter((a) => a.id !== targetUserId).length === 0;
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
 * (`FOR NO KEY UPDATE`, ordered by id so concurrent callers cannot deadlock; F3: plain
 * `FOR UPDATE` conflicts with the `FOR KEY SHARE` that audit/grant foreign-key inserts take on
 * `users` and deadlocked against concurrent grant approvals), confirm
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
    const admins = await lockActiveAdmins(tx);
    // The actor's LIVE role: they must be a locked, active admin.
    if (!admins.some((a) => a.id === ctx.actor.userId)) {
      throw new ActionFailure('forbidden', 'Not permitted.');
    }

    const targets = await tx.$queryRaw<{ orgRole: OrgRole }[]>`
      SELECT org_role AS "orgRole" FROM users WHERE id = ${input.userId}::uuid FOR NO KEY UPDATE`;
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
      wouldOrphanAdmins(admins, input.userId)
    ) {
      return actionFail('last_admin', "You can't remove the last org admin.");
    }

    await tx.user.update({ data: { orgRole: input.role }, where: { id: input.userId } });
    await auditInTx(
      tx,
      {
        action: 'ROLE_GRANT',
        actorUserId: ctx.actor.userId,
        justification: `Set org role to ${input.role} (was ${target.orgRole})`,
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
    const member = { leftAt: null, teamId: input.teamId, userId: input.userId };
    const before = await tx.teamMember.findFirst({
      select: { roleInTeam: true },
      where: member,
    });
    const { count } = await tx.teamMember.updateMany({
      data: { roleInTeam: input.role },
      // A deactivated account only ever loses access.
      where: input.role === 'MEMBER' ? member : { ...member, user: { deactivatedAt: null } },
    });
    if (count === 0) {
      return actionFail('conflict', 'Active member not found — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: 'ROLE_GRANT',
        actorUserId: ctx.actor.userId,
        justification: `Set team role to ${input.role} (was ${before?.roleInTeam ?? 'unknown'})`,
        targetTeamId: input.teamId,
        targetUserId: input.userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ role: input.role });
  });
}
