import { auditInTx } from '@ai-agents-observability/access';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { inTransaction, lockActor } from './roles';

export type SetTeamRetentionInput = {
  teamId: string;
  /** `null` clears the override (team reverts to the global default). */
  retentionDays: number | null;
};

/**
 * Set or clear a team's transcript-retention override (P9-004). The stored value
 * is the admin's literal intent (the sweep job clamps to the org maximum); only
 * `policy.minRetentionDays` is enforced here (1 on web, 30 on mcp).
 */
export async function setTeamRetention(
  ctx: ActionCtx,
  input: SetTeamRetentionInput,
): Promise<ActionOutcome<{ retentionDays: number | null }>> {
  if (!input.teamId) {
    return actionFail('invalid_input', 'Missing team.');
  }
  const { retentionDays } = input;
  const min = ctx.policy.minRetentionDays;
  if (retentionDays !== null && (!Number.isInteger(retentionDays) || retentionDays < min)) {
    return actionFail(
      'invalid_input',
      `Retention must be a whole number of days (${min} or more).`,
    );
  }
  return inTransaction(ctx, async (tx) => {
    await lockActor(tx, ctx, 'admin');
    const { count } = await tx.team.updateMany({
      data: { retentionDays },
      where: { id: input.teamId },
    });
    if (count === 0) {
      return actionFail('conflict', 'Team not found — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: 'RETENTION_OVERRIDE_CHANGED',
        actorUserId: ctx.actor.userId,
        justification:
          retentionDays === null
            ? 'Cleared retention override (revert to global default)'
            : `Set retention override to ${retentionDays} days`,
        targetTeamId: input.teamId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ retentionDays });
  });
}
