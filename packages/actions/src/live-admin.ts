import { auditInTx } from '@ai-agents-observability/access';
import type { Prisma, PrismaClient } from '@ai-agents-observability/db';

import type { ActionCtx } from './ctx';
import { ActionFailure, type ActionOutcome, actionFail, actionOk, isActionFailure } from './errors';
import { lockActor, withTxRetry } from './roles';

export type Tx = Prisma.TransactionClient;

/**
 * The in-transaction LIVE role re-check (F8/F1): `lockActor(tx, ctx, 'admin')`,
 * i.e. `SELECT ... FOR NO KEY UPDATE` (the strongest mode this transaction needs, taken once
 * and first; see `lockActor`), so a concurrent demotion or deactivation cannot
 * commit between this check and the write. Refusal is `forbidden`.
 */
export async function assertLiveOrgAdmin(tx: Tx, ctx: Pick<ActionCtx, 'actor'>): Promise<void> {
  await lockActor(tx, ctx, 'admin');
}

/**
 * Pre-flight gate for paths that must refuse non-admins BEFORE a DNS lookup is
 * made on their behalf. A plain read: advisory only; the write transaction
 * re-checks under the lock via {@link adminWrite}.
 */
export async function precheckLiveOrgAdmin(
  db: Pick<PrismaClient, 'user'>,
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
    const value = await withTxRetry(
      () =>
        ctx.db.$transaction(async (tx) => {
          await assertLiveOrgAdmin(tx, ctx);
          return fn(tx);
        }),
      ctx.db,
    );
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
