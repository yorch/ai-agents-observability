import { auditInTx } from '@ai-agents-observability/access';
import {
  AuditAction,
  findUsersByEmail,
  GrantScope,
  normalizeEmail,
} from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { type ActionOutcome, actionFail, actionOk } from './errors';
import { liveTx } from './roles';

export const SHARE_ALLOWED_DAYS = [1, 7, 30] as const;
export const SHARE_DEFAULT_DAYS = 7;
const DAY_MS = 86_400_000;

export type ShareSessionInput = { sessionId: string; email: string; days?: number };

/**
 * Owner shares one session with another account by email: an auto-approved
 * SINGLE_SESSION grant (owner consent means immediate access). Ownership, the
 * target's liveness and the duplicate check all run inside the transaction that
 * writes the grant and its `GRANT_APPROVED` row.
 */
export async function shareSession(
  ctx: ActionCtx,
  input: ShareSessionInput,
): Promise<
  ActionOutcome<{
    email: string;
    sessionId: string;
    grantId: string;
    days: number;
    /** GitHub login of the account the address resolved to, so the owner can check who it is. */
    recipientLogin: string | null;
  }>
> {
  const sessionId = input.sessionId.trim();
  const email = normalizeEmail(input.email);
  const days = input.days ?? SHARE_DEFAULT_DAYS;
  if (!sessionId || !email) {
    return actionFail('invalid_input', 'Session ID and email are required.');
  }
  if (!(SHARE_ALLOWED_DAYS as readonly number[]).includes(days)) {
    return actionFail('invalid_input', 'Share duration must be 1, 7 or 30 days.');
  }
  const actorId = ctx.actor.userId;

  return liveTx(ctx.db, ctx, async (tx) => {
    const session = await tx.session.findFirst({
      select: { sessionId: true },
      where: { sessionId, userId: actorId },
    });
    if (!session) {
      return actionFail('not_found', 'Session not found.');
    }
    const [target, ...others] = (await findUsersByEmail(tx, email)).filter(
      (u) => u.deactivatedAt === null,
    );
    if (others.length > 0) {
      return actionFail(
        'conflict',
        `More than one account uses ${email}. Ask an administrator to fix that first.`,
      );
    }
    if (!target) {
      return actionFail('not_found', `No account found for ${email}.`);
    }
    if (target.id === actorId) {
      return actionFail('self_action_refused', 'You cannot share a session with yourself.');
    }
    const now = ctx.now();
    const existing = await tx.accessGrant.findFirst({
      where: {
        expiresAt: { gt: now },
        grantedAt: { not: null },
        // An investigation grant to the same person is not this owner's share.
        grantedByUserId: actorId,
        granteeUserId: target.id,
        revokedAt: null,
        targetSessionId: sessionId,
      },
    });
    if (existing) {
      return actionFail('conflict', `Already shared with ${email}.`);
    }

    const grant = await tx.accessGrant.create({
      data: {
        expiresAt: new Date(now.getTime() + days * DAY_MS),
        grantedAt: now,
        grantedByUserId: actorId,
        granteeUserId: target.id,
        justification: `Session owner shared directly (${days}d)`,
        scope: GrantScope.SINGLE_SESSION,
        targetSessionId: sessionId,
      },
      select: { id: true },
    });
    await auditInTx(
      tx,
      {
        action: AuditAction.GRANT_APPROVED,
        actorUserId: actorId,
        justification: `Owner shared session with ${email} for ${days} day(s)`,
        targetSessionId: sessionId,
        targetUserId: target.id,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({
      days,
      email,
      grantId: grant.id,
      recipientLogin: target.githubLogin,
      sessionId,
    });
  });
}

export type RevokeShareInput = { grantId: string; sessionId: string };

/**
 * Owner withdraws a share they made on their own session. Every refusal names what went wrong. An
 * admin-approved investigation grant is visible to the owner but is not theirs to end.
 */
export async function revokeShare(
  ctx: ActionCtx,
  input: RevokeShareInput,
): Promise<ActionOutcome<{ grantId: string; sessionId: string }>> {
  const grantId = input.grantId.trim();
  const sessionId = input.sessionId.trim();
  if (!grantId || !sessionId) {
    return actionFail(
      'invalid_input',
      'Could not tell which share to revoke — refresh and try again.',
    );
  }
  const actorId = ctx.actor.userId;

  return liveTx(ctx.db, ctx, async (tx) => {
    const session = await tx.session.findFirst({
      select: { sessionId: true },
      where: { sessionId, userId: actorId },
    });
    if (!session) {
      return actionFail('not_found', 'Session not found.');
    }
    // Read without the revokedAt filter so "already revoked" and "gone" differ.
    const grant = await tx.accessGrant.findFirst({
      where: { id: grantId, targetSessionId: sessionId },
    });
    if (!grant) {
      return actionFail('not_found', 'That share no longer exists — refresh and try again.');
    }
    if (grant.grantedByUserId !== actorId) {
      return actionFail(
        'policy_denied',
        'An administrator approved this access, so only an administrator can end it.',
      );
    }
    if (grant.revokedAt) {
      return actionFail('conflict', 'That share was already revoked — refresh and try again.');
    }
    const { count } = await tx.accessGrant.updateMany({
      data: { revokedAt: ctx.now() },
      where: { id: grantId, revokedAt: null },
    });
    if (count === 0) {
      return actionFail('conflict', 'That share was already revoked — refresh and try again.');
    }
    await auditInTx(
      tx,
      {
        action: AuditAction.GRANT_REVOKED,
        actorUserId: actorId,
        targetSessionId: sessionId,
        targetUserId: grant.granteeUserId,
      },
      ctx.meta,
      ctx.actor.channel,
    );
    return actionOk({ grantId, sessionId });
  });
}
