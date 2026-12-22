import { auditInTx } from '@ai-agents-observability/access';
import type { GrantScope } from '@ai-agents-observability/db';
import { auditUserRef } from '@ai-agents-observability/schemas';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { inTransaction, lockActor } from './roles';

/** The `id` when a user row exists for it, else `undefined`. One indexed primary-key read. */
async function liveUserId(
  tx: Parameters<Parameters<typeof inTransaction>[1]>[0],
  id: string | null,
): Promise<string | undefined> {
  if (!id) {
    return undefined;
  }
  const row = await tx.user.findFirst({ select: { id: true }, where: { id } });
  return row ? id : undefined;
}

/**
 * The owner of the session a grant names. Single-session grants carry only the session id, and the
 * audit feed is filtered by target user, so without this the person being investigated never sees
 * the grant being requested, approved or ended.
 */
async function sessionOwner(
  tx: Parameters<Parameters<typeof inTransaction>[1]>[0],
  sessionId: string | null,
): Promise<string | undefined> {
  if (!sessionId) {
    return undefined;
  }
  const session = await tx.session.findFirst({
    select: { userId: true },
    // run-kind-exempt: one session by id. A grant can name a CI or eval session too.
    where: { runKind: { in: ['INTERACTIVE', 'CI', 'EVAL'] }, sessionId },
  });
  return session?.userId;
}

const DANGLING_TARGET_MESSAGE = 'The requested target no longer exists; the request was closed.';

/** Default grant lifetime when an approver doesn't specify one (P9-003). */
export const DEFAULT_GRANT_HOURS = 48;

const HOUR_MS = 3_600_000;

/**
 * Positive hours, else the default. Hours above `maxGrantHours` are REJECTED
 * (F8: never silently clamped, which would report a shorter grant than asked
 * for as a plain success); `null` means the request is over the cap.
 */
export function resolveGrantHours(
  raw: number | null | undefined,
  maxGrantHours: number,
): number | null {
  const hours = typeof raw === 'number' && raw > 0 ? raw : DEFAULT_GRANT_HOURS;
  return hours > maxGrantHours ? null : hours;
}

const hoursTooLong = (max: number) =>
  actionFail('invalid_input', `Grant duration can't exceed ${max} hours.`);

export type RequestGrantInput = {
  scope: GrantScope;
  justification: string;
  targetUserId?: string | null;
  targetSessionId?: string | null;
};

/** Request a time-boxed transcript-access grant (ORG_ADMIN or INVESTIGATOR). Starts unapproved. */
export async function requestGrant(
  ctx: ActionCtx,
  input: RequestGrantInput,
): Promise<ActionOutcome<{ id: string }>> {
  const justification = input.justification.trim();
  const targetUserId = input.targetUserId?.trim() || null;
  const targetSessionId = input.targetSessionId?.trim() || null;
  if (justification.length < 3) {
    return actionFail('invalid_input', 'Justification must be at least 3 characters.');
  }
  if (input.scope === 'SINGLE_SESSION' && !targetSessionId) {
    return actionFail('invalid_input', 'Single-session scope requires a target session id.');
  }
  if (input.scope === 'USER_SESSIONS' && !targetUserId) {
    return actionFail('invalid_input', 'User-sessions scope requires a target user id.');
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'grant_requester');
    // `audit_log.target_user_id` has a foreign key to users, and `access_grants.target_user_id`
    // has none. Do the SAME work for every target (one existence read, the grant row, the
    // audit row) so the caller cannot tell whether a user id exists: a missing, erased,
    // deactivated or live target all return the same success and the same row shape. Only
    // the audit row's target differs: it is left null when the user does not exist (an FK
    // insert would fail, which was an existence oracle). Approval re-checks the target.
    // A session id gets the same treatment: one read, and no trace of its result in the answer.
    const auditTargetUserId =
      (await sessionOwner(tx, targetSessionId)) ?? (await liveUserId(tx, targetUserId));
    const row = await tx.accessGrant.create({
      data: {
        granteeUserId: ctx.actor.userId,
        justification,
        scope: input.scope,
        targetSessionId,
        targetUserId,
      },
    });
    await auditInTx(
      tx,
      {
        action: 'GRANT_REQUESTED',
        actorUserId: ctx.actor.userId,
        justification,
        targetSessionId: targetSessionId ?? undefined,
        targetUserId: auditTargetUserId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ id: row?.id ?? '' });
  });
}

const SELF_APPROVAL_MESSAGE = "You can't approve your own access request — ask another admin.";

export type ApproveGrantInput = { id: string; hours?: number | null };

/**
 * Approve one pending grant. Refuses the actor's own request (on every channel)
 * and records the refusal; the expiry is capped at `policy.maxGrantHours`.
 */
export async function approveGrant(
  ctx: ActionCtx,
  input: ApproveGrantInput,
): Promise<ActionOutcome<{ expiresAt: Date }>> {
  if (!input.id) {
    return actionFail('invalid_input', 'Missing grant id — refresh and try again.');
  }
  const hours = resolveGrantHours(input.hours, ctx.policy.maxGrantHours);
  if (hours === null) {
    return hoursTooLong(ctx.policy.maxGrantHours);
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    const now = ctx.now();
    const expiresAt = new Date(now.getTime() + hours * HOUR_MS);

    const grant = await tx.accessGrant.findFirst({
      where: { grantedAt: null, id: input.id, revokedAt: null },
    });
    if (!grant) {
      return actionFail('conflict', 'Grant is no longer pending — refresh and try again.');
    }

    // A target erased after the request was filed: audit rows can't point at it (FK), and
    // nothing is left to grant. Close the request instead of failing on every attempt.
    const liveTarget = await liveUserId(tx, grant.targetUserId);
    if (grant.targetUserId && !liveTarget) {
      await closeDangling(tx, ctx, grant, now);
      return actionFail('conflict', DANGLING_TARGET_MESSAGE);
    }

    const auditTargetUserId = (await sessionOwner(tx, grant.targetSessionId)) ?? liveTarget;

    if (!ctx.policy.allowSelfApproval && grant.granteeUserId === ctx.actor.userId) {
      // The denial is data, not an exception: returning (not throwing) commits the row.
      await auditInTx(
        tx,
        {
          action: 'GRANT_DENIED',
          actorUserId: ctx.actor.userId,
          justification: 'Refused: self-approval of an access grant',
          targetSessionId: grant.targetSessionId ?? undefined,
          targetUserId: auditTargetUserId,
        },
        ctx.meta,
        ctx.actor.channel,
      );
      return actionFail('self_action_refused', SELF_APPROVAL_MESSAGE);
    }

    const { count } = await tx.accessGrant.updateMany({
      data: { expiresAt, grantedAt: now, grantedByUserId: ctx.actor.userId },
      where: { grantedAt: null, id: input.id, revokedAt: null },
    });
    if (count === 0) {
      return actionFail('conflict', 'Grant is no longer pending — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: 'GRANT_APPROVED',
        actorUserId: ctx.actor.userId,
        justification: `Approved access for ${auditUserRef(grant.granteeUserId)}, expires ${expiresAt.toISOString()}`,
        targetSessionId: grant.targetSessionId ?? undefined,
        targetUserId: auditTargetUserId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ expiresAt });
  });
}

export type ApproveAllResult = {
  approved: number;
  skippedOwn: number;
  /** Pending requests whose target user no longer exists: closed (revoked), not approved. */
  skippedMissingTarget: number;
  expiresAt: Date;
};

/**
 * Approve every pending grant except the actor's own. Each grant is updated and
 * audited individually inside the one transaction, so a request that lands
 * mid-way is neither approved nor missing its audit row.
 */
export async function approveAllPending(
  ctx: ActionCtx,
  input: {
    hours?: number | null;
    /** Limit the approval to these requests (what the approver was shown). */
    ids?: readonly string[];
  },
): Promise<ActionOutcome<ApproveAllResult>> {
  const hours = resolveGrantHours(input.hours, ctx.policy.maxGrantHours);
  if (hours === null) {
    return hoursTooLong(ctx.policy.maxGrantHours);
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    const now = ctx.now();
    const expiresAt = new Date(now.getTime() + hours * HOUR_MS);

    // id order: two concurrent bulk approvals update the same rows, so a stable order
    // keeps them from taking row locks in opposite orders (deadlock, REVIEW-db m5).
    const pending = await tx.accessGrant.findMany({
      orderBy: { id: 'asc' },
      where: {
        grantedAt: null,
        revokedAt: null,
        ...(input.ids ? { id: { in: [...input.ids] } } : {}),
      },
    });
    const own = ctx.policy.allowSelfApproval
      ? []
      : pending.filter((g) => g.granteeUserId === ctx.actor.userId);
    const candidates = pending.filter((g) => !own.includes(g));
    const targetIds = [
      ...new Set(candidates.flatMap((g) => (g.targetUserId ? [g.targetUserId] : []))),
    ];
    const live = new Set(
      targetIds.length === 0
        ? []
        : (await tx.user.findMany({ select: { id: true }, where: { id: { in: targetIds } } })).map(
            (u: { id: string }) => u.id,
          ),
    );
    const dangling = candidates.filter((g) => g.targetUserId && !live.has(g.targetUserId));
    for (const g of dangling) {
      await closeDangling(tx, ctx, g, now);
    }
    const approvable = candidates.filter((g) => !dangling.includes(g));
    if (approvable.length === 0) {
      return actionFail(
        'conflict',
        dangling.length > 0
          ? DANGLING_TARGET_MESSAGE
          : own.length > 0
            ? 'Only your own requests are pending — another admin must approve them.'
            : 'No pending requests — refresh and try again.',
      );
    }

    let approved = 0;
    for (const g of approvable) {
      const { count } = await tx.accessGrant.updateMany({
        data: { expiresAt, grantedAt: now, grantedByUserId: ctx.actor.userId },
        where: { grantedAt: null, id: g.id, revokedAt: null },
      });
      if (count === 0) {
        continue;
      }
      approved += 1;
      await auditInTx(
        tx,
        {
          action: 'GRANT_APPROVED',
          actorUserId: ctx.actor.userId,
          justification: `Approved access for ${auditUserRef(g.granteeUserId)} (bulk approval), expires ${expiresAt.toISOString()}`,
          targetSessionId: g.targetSessionId ?? undefined,
          targetUserId: (await sessionOwner(tx, g.targetSessionId)) ?? g.targetUserId ?? undefined,
        },
        ctx.meta,
        ctx.actor.channel,
      );
    }
    if (approved === 0) {
      return actionFail('conflict', 'No pending requests — refresh and try again.');
    }
    return actionOk({
      approved,
      expiresAt,
      skippedMissingTarget: dangling.length,
      skippedOwn: own.length,
    });
  });
}

/** Revoke an active (or pending) grant immediately. */
export async function revokeGrant(
  ctx: ActionCtx,
  input: { id: string },
): Promise<ActionOutcome<{ id: string; wasPending: boolean }>> {
  if (!input.id) {
    return actionFail('invalid_input', 'Missing grant id — refresh and try again.');
  }
  const stale = 'Grant already revoked or not found — refresh and try again.';
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    const grant = await tx.accessGrant.findFirst({ where: { id: input.id, revokedAt: null } });
    if (!grant) {
      return actionFail('conflict', stale);
    }
    const { count } = await tx.accessGrant.updateMany({
      data: { revokedAt: ctx.now() },
      where: { id: input.id, revokedAt: null },
    });
    if (count === 0) {
      return actionFail('conflict', stale);
    }
    await auditInTx(
      tx,
      {
        action: 'GRANT_REVOKED',
        actorUserId: ctx.actor.userId,
        justification: grant.grantedAt
          ? `Ended the access of ${auditUserRef(grant.granteeUserId)}`
          : `Declined the access request of ${auditUserRef(grant.granteeUserId)}`,
        targetSessionId: grant.targetSessionId ?? undefined,
        targetUserId:
          (await sessionOwner(tx, grant.targetSessionId)) ??
          (await liveUserId(tx, grant.targetUserId)),
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ id: input.id, wasPending: grant.grantedAt === null });
  });
}

/**
 * Revoke a pending grant whose target user is gone, audited without the (FK-bound) target.
 * Runs inside the caller's transaction and commits with it, even when the caller then
 * returns a failure outcome.
 */
async function closeDangling(
  tx: Parameters<Parameters<typeof inTransaction>[1]>[0],
  ctx: ActionCtx,
  grant: { id: string; targetSessionId: string | null },
  now: Date,
): Promise<void> {
  const { count } = await tx.accessGrant.updateMany({
    data: { revokedAt: now },
    where: { grantedAt: null, id: grant.id, revokedAt: null },
  });
  if (count === 0) {
    return;
  }
  await auditInTx(
    tx,
    {
      action: 'GRANT_REVOKED',
      actorUserId: ctx.actor.userId,
      justification: 'Closed: the requested target user no longer exists',
      targetSessionId: grant.targetSessionId ?? undefined,
    },
    ctx.meta,
    ctx.actor.channel,
  );
}
