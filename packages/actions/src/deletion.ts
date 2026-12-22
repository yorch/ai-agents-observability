import { auditInTx } from '@ai-agents-observability/access';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { inTransaction, liveTx, lockActiveAdmins, lockActor, wouldOrphanAdmins } from './roles';

/**
 * Queue erasure of the actor's own data (executed later by the ingest
 * `run-deletions` job). Any active user may do this, except the last org admin
 * who would stay: nobody could then grant the role again. An admin who already
 * asked to be erased does not count as staying. The job checks once more, since
 * other admins can leave while the request waits. The request row and its audit
 * row commit together.
 */
export async function requestAccountDeletion(
  ctx: ActionCtx,
  input: { reason?: string | null } = {},
): Promise<ActionOutcome<{ queued: true }>> {
  const reason = typeof input.reason === 'string' ? input.reason : 'user_requested';
  const userId = ctx.actor.userId;
  return inTransaction(ctx, async (tx) => {
    // Admins first, then the actor: the lock order setOrgRole uses. Under these locks two
    // admins cannot both miss the other's request.
    const admins = await lockActiveAdmins(tx);
    const role = await lockActor(tx, ctx, 'any');
    const pending = await tx.deletionRequest.findMany({
      select: { userId: true },
      where: { processedAt: null, userId: { in: [userId, ...admins.map((a) => a.id)] } },
    });
    const leaving = new Set(pending.map((r) => r.userId));
    if (leaving.has(userId)) {
      return actionFail('conflict', 'You have already asked for your data to be deleted.');
    }
    const staying = admins.filter((a) => !leaving.has(a.id));
    if (role === 'ORG_ADMIN' && wouldOrphanAdmins(staying, userId)) {
      return actionFail(
        'last_admin',
        leaving.size > 0
          ? 'Every other org admin has also asked to be deleted. Promote another admin first, then delete your account.'
          : "You're the last org admin. Promote another admin first, then delete your account.",
      );
    }
    await tx.deletionRequest.create({ data: { reason, userId } });
    await auditInTx(
      tx,
      {
        action: 'DELETE_REQUEST',
        actorUserId: userId,
        justification: 'User requested data deletion',
        targetUserId: userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ queued: true as const });
  });
}

/**
 * Withdraw the actor's pending erasure. The actor row is locked, and the job re-reads the request
 * under the same lock, so either this wins and nothing is erased or the account is already gone.
 */
export async function cancelAccountDeletion(
  ctx: ActionCtx,
): Promise<ActionOutcome<{ cancelled: true }>> {
  const userId = ctx.actor.userId;
  return liveTx(ctx.db, ctx, async (tx) => {
    const { count } = await tx.deletionRequest.deleteMany({ where: { processedAt: null, userId } });
    if (count === 0) {
      return actionFail('conflict', 'There is no pending deletion request to cancel.');
    }
    await auditInTx(
      tx,
      {
        action: 'DELETE_REQUEST',
        actorUserId: userId,
        justification: 'User cancelled the data deletion request',
        targetUserId: userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ cancelled: true as const });
  });
}
