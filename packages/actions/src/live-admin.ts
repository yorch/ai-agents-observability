import { auditInTx } from '@ai-agents-observability/access';
import type { Prisma, PrismaClient } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { ActionFailure, type ActionOutcome, actionFail, actionOk, isActionFailure } from './errors';

export type Tx = Prisma.TransactionClient;

/**
 * The in-transaction LIVE role re-check (F8). The actor's role is never carried
 * into a write: it is re-read here, inside the write transaction, so a demotion
 * or deactivation between the web/mcp check and the write is caught. A refusal
 * is `forbidden` (web adapters map it to a 404).
 */
export async function assertLiveOrgAdmin(
  db: Pick<PrismaClient, 'user'> | Pick<Tx, 'user'>,
  userId: string,
): Promise<void> {
  const user = await db.user.findUnique({
    select: { deactivatedAt: true, orgRole: true },
    where: { id: userId },
  });
  if (!user || user.deactivatedAt !== null || user.orgRole !== 'ORG_ADMIN') {
    throw new ActionFailure('forbidden', 'Not found.');
  }
}

/**
 * Runs `fn` in one transaction whose first statement is the live admin check.
 * An {@link ActionFailure} thrown anywhere inside rolls the transaction back and
 * becomes a typed outcome; any other error propagates.
 */
export async function adminWrite<T>(
  ctx: Pick<ActionCtx, 'db' | 'actor'>,
  fn: (tx: Tx) => Promise<T>,
): Promise<ActionOutcome<T>> {
  try {
    const value = await ctx.db.$transaction(async (tx) => {
      await assertLiveOrgAdmin(tx, ctx.actor.userId);
      return fn(tx);
    });
    return actionOk(value);
  } catch (err) {
    if (isActionFailure(err)) {
      return actionFail(err.code, err.message);
    }
    throw err;
  }
}

/** Audit-row justification bound (packages/access MAX_JUSTIFICATION_LENGTH). */
const JUSTIFICATION_MAX = 1000;

function clip(text: string, max = JUSTIFICATION_MAX): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** Writes the in-transaction audit row for `ctx.actor`. */
export function auditAdmin(
  tx: Tx,
  ctx: Pick<ActionCtx, 'actor' | 'meta'>,
  action: Parameters<typeof auditInTx>[1]['action'],
  justification: string,
): Promise<void> {
  return auditInTx(
    tx,
    { action, actorUserId: ctx.actor.userId, justification: clip(justification) },
    ctx.meta,
    ctx.actor.channel,
  );
}
