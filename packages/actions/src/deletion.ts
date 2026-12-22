import { auditInTx } from '@ai-agents-observability/access';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { inTransaction, lockActiveAdmins, lockActor, wouldOrphanAdmins } from './roles';

/**
 * Queue erasure of the actor's own data (executed later by the ingest
 * `run-deletions` job). Any active user may do this, except the last active org
 * admin: nobody could then grant the role again. The job checks once more, since
 * other admins can leave while the request waits. The request row and its audit
 * row commit together.
 */
export async function requestAccountDeletion(
  ctx: ActionCtx,
  input: { reason?: string | null } = {},
): Promise<ActionOutcome<{ queued: true }>> {
  const reason = typeof input.reason === 'string' ? input.reason : 'user_requested';
  return inTransaction(ctx, async (tx) => {
    // Admins first, then the actor: the lock order setOrgRole uses.
    const admins = await lockActiveAdmins(tx);
    const role = await lockActor(tx, ctx, 'any');
    if (role === 'ORG_ADMIN' && wouldOrphanAdmins(admins, ctx.actor.userId)) {
      return actionFail(
        'last_admin',
        "You're the last org admin. Promote another admin first, then delete your account.",
      );
    }
    await tx.deletionRequest.create({ data: { reason, userId: ctx.actor.userId } });
    await auditInTx(
      tx,
      {
        action: 'DELETE_REQUEST',
        actorUserId: ctx.actor.userId,
        justification: 'User requested data deletion',
        targetUserId: ctx.actor.userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ queued: true as const });
  });
}
