import { auditInTx } from '@ai-agents-observability/access';
import { AuditAction } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

/**
 * Revokes one of the actor's own CLI/hook tokens. Revoke only: minting stays
 * out of the shared layer. Ownership and liveness are checked in the same
 * transaction as the update and its `HOOK_TOKEN_REVOKED` row.
 */
export async function revokeHookToken(
  ctx: ActionCtx,
  input: { tokenId: string },
): Promise<ActionOutcome<{ tokenId: string }>> {
  const tokenId = input.tokenId;
  const userId = ctx.actor.userId;

  return liveTx(ctx.db, ctx, async (tx) => {
    const token = await tx.authToken.findFirst({
      select: { revokedAt: true },
      where: { id: tokenId, kind: 'HOOK', userId },
    });
    if (!token) {
      return actionFail('not_found', 'Token not found');
    }
    if (token.revokedAt) {
      return actionFail('conflict', 'Token already revoked');
    }
    const { count } = await tx.authToken.updateMany({
      data: { revokedAt: ctx.now() },
      where: { id: tokenId, kind: 'HOOK', revokedAt: null, userId },
    });
    if (count === 0) {
      return actionFail('conflict', 'Token already revoked');
    }
    await auditInTx(
      tx,
      {
        action: AuditAction.HOOK_TOKEN_REVOKED,
        actorUserId: userId,
        justification:
          ctx.actor.channel.kind === 'web'
            ? 'User revoked hook token via dashboard'
            : 'User revoked hook token via mcp',
        targetUserId: userId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ tokenId });
  });
}
