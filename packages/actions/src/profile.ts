import { auditInTx } from '@ai-agents-observability/access';
import { isUniqueViolation } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

export const MAX_DISPLAY_NAME_LENGTH = 120;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type UpdateProfileInput = {
  /** Trimmed here; empty clears the display name. */
  displayName: string;
  /**
   * WEB ONLY. The email is the login identifier and the key a share resolves
   * its target by, so changing it never goes over mcp: any channel other than
   * `web` that supplies it is refused. `undefined` leaves the email untouched;
   * an empty string clears it (today's web behaviour).
   */
  email?: string | undefined;
};

/** MCP display-name changes allowed per user per rolling 24 hours (design 4.2). */
export const PROFILE_CHANGES_PER_DAY = 5;
const DAY_MS = 86_400_000;

export type ProfileField = 'display_name' | 'email';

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
 * Own-profile write: display name, and (web only) email. Audited as PROFILE_UPDATED in the
 * same transaction, recording WHICH fields changed and never their values (the email is PII).
 * A save that changes nothing writes nothing and no audit row. On the MCP channel a display
 * name change is capped at {@link PROFILE_CHANGES_PER_DAY} per rolling day, counted from the
 * audit rows AFTER the actor-row lock, so concurrent same-user calls queue and cannot both pass
 * at 4/5.
 */
export async function updateProfile(
  ctx: ActionCtx,
  input: UpdateProfileInput,
): Promise<
  ActionOutcome<{ displayName: string | null; email?: string | null; changed: ProfileField[] }>
> {
  const displayName = input.displayName.trim();
  if (displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    return actionFail(
      'invalid_input',
      `Display name must be ${MAX_DISPLAY_NAME_LENGTH} characters or fewer.`,
    );
  }
  let email: string | null | undefined;
  if (input.email !== undefined) {
    if (ctx.actor.channel.kind !== 'web') {
      return actionFail('policy_denied', 'Email can only be changed from the web app.');
    }
    const trimmed = input.email.trim();
    if (trimmed && !EMAIL_PATTERN.test(trimmed)) {
      return actionFail('invalid_input', 'Enter a valid email address.');
    }
    email = trimmed || null;
  }

  try {
    return await liveTx(ctx.db, ctx, async (tx) => {
      const current = await tx.user.findUnique({
        select: { displayName: true, email: true },
        where: { id: ctx.actor.userId },
      });
      const nextName = displayName || null;
      const changed: ProfileField[] = [];
      if ((current?.displayName ?? null) !== nextName) {
        changed.push('display_name');
      }
      if (email !== undefined && (current?.email ?? null) !== email) {
        changed.push('email');
      }
      const shape = (v: { displayName: string | null; email: string | null }) =>
        actionOk({
          changed,
          displayName: v.displayName,
          ...(email === undefined ? {} : { email: v.email }),
        });
      if (changed.length === 0) {
        return shape({ displayName: current?.displayName ?? null, email: current?.email ?? null });
      }
      if (
        changed.includes('display_name') &&
        ctx.actor.channel.kind !== 'web' &&
        (await countMcpProfileChanges(tx, ctx.actor.userId, ctx.now())) >= PROFILE_CHANGES_PER_DAY
      ) {
        return actionFail(
          'rate_limited',
          `Display name can be changed at most ${PROFILE_CHANGES_PER_DAY} times per day.`,
        );
      }
      const updated = await tx.user.update({
        data: {
          ...(changed.includes('display_name') ? { displayName: nextName } : {}),
          ...(changed.includes('email') && email !== undefined ? { email } : {}),
        },
        select: { displayName: true, email: true },
        where: { id: ctx.actor.userId },
      });
      await auditInTx(
        tx,
        {
          action: 'PROFILE_UPDATED',
          actorUserId: ctx.actor.userId,
          justification: `Changed fields: ${changed.join(', ')}`,
          targetUserId: ctx.actor.userId,
        },
        ctx.meta,
        ctx.actor.channel,
      );
      return shape(updated);
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      return actionFail('conflict', 'That email is already used by another account.');
    }
    throw err;
  }
}
