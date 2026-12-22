import { auditInTx } from '@ai-agents-observability/access';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

export const MAX_DISPLAY_NAME_LENGTH = 120;

export type UpdateProfileInput = {
  /** Trimmed here; empty clears the display name. */
  displayName: string;
};

/** MCP display-name changes allowed per user per rolling 24 hours (design 4.2). */
export const PROFILE_CHANGES_PER_DAY = 5;
const DAY_MS = 86_400_000;

export type ProfileField = 'display_name';

/** The slice of a transaction (or client) the durable limit reads. */
type AuditCounter = { auditLog: { count(args: object): Promise<number> } };

/**
 * Durable count behind the MCP display-name limit: this user's PROFILE_UPDATED rows in the
 * 24 hours before `now` that were written THROUGH MCP (an `audit_log_context` row with
 * channel MCP exists only for those; a human's web edit writes none and must not consume the
 * agent's budget). The scan rides `audit_log_actor_user_id_ts_idx`.
 */
export async function countMcpProfileChanges(
  db: AuditCounter,
  userId: string,
  now: Date,
): Promise<number> {
  return db.auditLog.count({
    where: {
      action: 'PROFILE_UPDATED',
      actorUserId: userId,
      context: { is: { channel: 'MCP' } },
      justification: { contains: 'display_name' },
      ts: { gte: new Date(now.getTime() - DAY_MS) },
    },
  });
}

/**
 * Own-profile write: the display name. There is no email here, on any channel: the address is what
 * a share resolves its recipient by and what a password account signs in with, and nothing would
 * check that the user owns the one they typed. It comes from GitHub at sign-in or from
 * `scripts/create-password-user.ts`.
 *
 * Audited as PROFILE_UPDATED in the same transaction, recording WHICH fields changed and never
 * their values. A save that changes nothing writes nothing and no audit row. On the MCP channel a
 * display name change is capped at {@link PROFILE_CHANGES_PER_DAY} per rolling day, counted from
 * the audit rows AFTER the actor-row lock, so concurrent same-user calls queue and cannot both pass
 * at 4/5.
 */
export async function updateProfile(
  ctx: ActionCtx,
  input: UpdateProfileInput,
): Promise<ActionOutcome<{ displayName: string | null; changed: ProfileField[] }>> {
  const displayName = input.displayName.trim() || null;
  if (displayName && displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return actionFail(
      'invalid_input',
      `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
    );
  }

  return liveTx<{ displayName: string | null; changed: ProfileField[] }>(
    ctx.db,
    ctx,
    async (tx) => {
      const current = await tx.user.findUnique({
        select: { displayName: true },
        where: { id: ctx.actor.userId },
      });
      if ((current?.displayName ?? null) === displayName) {
        return actionOk({ changed: [], displayName });
      }
      if (
        ctx.actor.channel.kind !== 'web' &&
        (await countMcpProfileChanges(tx, ctx.actor.userId, ctx.now())) >= PROFILE_CHANGES_PER_DAY
      ) {
        return actionFail(
          'rate_limited',
          `Display name can be changed at most ${PROFILE_CHANGES_PER_DAY} times per day.`,
        );
      }
      const updated = await tx.user.update({
        data: { displayName },
        select: { displayName: true },
        where: { id: ctx.actor.userId },
      });
      await auditInTx(
        tx,
        {
          action: 'PROFILE_UPDATED',
          actorUserId: ctx.actor.userId,
          justification: 'Changed fields: display_name',
          targetUserId: ctx.actor.userId,
        },
        ctx.meta,
        ctx.actor.channel,
      );
      return actionOk({ changed: ['display_name'], displayName: updated.displayName });
    },
  );
}
