import { isIP } from 'node:net';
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
  | 'MCP_STEPUP_APPROVED';

/** Longest user agent stored on an audit row. Longer values are truncated, not rejected. */
export const MAX_AUDIT_USER_AGENT_LENGTH = 256;
/** Longest client IP stored on an audit row (IPv6 with a zone id fits well inside this). */
export const MAX_AUDIT_IP_LENGTH = 64;

// Control characters (C0, DEL, C1) and the Unicode line/paragraph separators.
// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

function boundText(v: string | null | undefined, max: number): string | null {
  if (typeof v !== 'string') {
    return null;
  }
  const cleaned = v.replace(CONTROL_CHARS, ' ').trim();
  return cleaned === '' ? null : cleaned.slice(0, max);
}

/**
 * The user agent is attacker-controlled request data: strip control characters (no
 * NUL, which Postgres rejects, and no line breaks for log or CSV injection) and cap
 * the length. Empty becomes null. Never interpret it; render it as inert text.
 */
export function boundUserAgent(v: string | null | undefined): string | null {
  return boundText(v, MAX_AUDIT_USER_AGENT_LENGTH);
}

/**
 * The client IP for an audit row. Only a syntactically valid IPv4/IPv6 address (`node:net`
 * `isIP`) is stored; anything else, including any other string up to the length cap, is
 * null. Callers resolve the address with `resolveClientIp`, but this does not trust them:
 * a forensic column must never hold an arbitrary attacker-chosen string.
 */
export function boundIp(v: string | null | undefined): string | null {
  const text = boundText(v, MAX_AUDIT_IP_LENGTH);
  return text !== null && isIP(text) !== 0 ? text : null;
}

/** One audit row plus its `audit_log_context` side row, in the caller's transaction. */
export async function writeAudit(
  tx: Tx,
  input: {
    action: McpAuditAction;
    userId: string;
    clientId?: string | undefined;
    tokenJti?: string | undefined;
    justification?: string | undefined;
    /** Request metadata, web-originated rows only. Bounded here; stored on `audit_log`. */
    ip?: string | null | undefined;
    userAgent?: string | null | undefined;
  },
): Promise<void> {
  const ip = boundIp(input.ip);
  const userAgent = boundUserAgent(input.userAgent);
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
      // Only present when a caller supplied them, so MCP-originated rows keep their
      // exact previous shape.
      ...(ip === null ? {} : { ip }),
      ...(userAgent === null ? {} : { userAgent }),
    },
  });
}
