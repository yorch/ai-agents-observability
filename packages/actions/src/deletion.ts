import { auditInTx } from '@ai-agents-observability/access';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionOk } from './errors';
import { inTransaction, lockActor } from './roles';

/**
 * Queue erasure of the actor's own data (executed later by the ingest
 * `run-deletions` job). Any active user may do this; the request row and its
 * audit row commit together.
 */
export async function requestAccountDeletion(
  ctx: ActionCtx,
  input: { reason?: string | null } = {},
): Promise<ActionOutcome<{ queued: true }>> {
  const reason = typeof input.reason === 'string' ? input.reason : 'user_requested';
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'any');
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
