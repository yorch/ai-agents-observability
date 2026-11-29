import type { Prisma, PrismaClient } from '@ai-agents-observability/db';

// Type-only import on purpose: this package never constructs a client. The caller
// passes one (or a transaction handle), so it runs under Node (web) and Bun (mcp).

export type DbClient = PrismaClient;
export type Tx = Prisma.TransactionClient;
export type DbOrTx = PrismaClient | Prisma.TransactionClient;

/**
 * Run `fn` in a transaction. Given a root client this opens one; given a
 * transaction handle (the caller is already inside one, e.g. a write path consuming
 * a confirmation) it joins it.
 */
export async function inTx<T>(db: DbOrTx, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if ('$transaction' in db && typeof db.$transaction === 'function') {
    // Explicit bounds (REVIEW-db m9): Prisma's defaults (2 s wait / 5 s run) turn pool
    // pressure into `Unable to start a transaction` -> server_error.
    return (db as PrismaClient).$transaction((tx) => fn(tx), { maxWait: 5_000, timeout: 10_000 });
  }
  return fn(db as Tx);
}

export type McpAuditAction =
  | 'MCP_CONSENT_GRANTED'
  | 'MCP_TOKEN_REVOKED'
  | 'MCP_TOKEN_REUSE_DETECTED'
  | 'MCP_TOKEN_REFRESH_RACE'
  | 'MCP_STEPUP_APPROVED';

/** One audit row plus its `audit_log_context` side row, in the caller's transaction. */
export async function writeAudit(
  tx: Tx,
  input: {
    action: McpAuditAction;
    userId: string;
    clientId?: string | undefined;
    tokenJti?: string | undefined;
    justification?: string | undefined;
  },
): Promise<void> {
  await tx.auditLog.create({
    data: {
      action: input.action,
      actorUserId: input.userId,
      context: {
        create: {
          channel: 'MCP',
          clientId: input.clientId ?? null,
          tokenJti: input.tokenJti ?? null,
        },
      },
      justification: input.justification ?? null,
      targetUserId: input.userId,
    },
  });
}
