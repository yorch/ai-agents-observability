import type { AuditAction, PrismaClient } from '@ai-agents-observability/db';
import type { Channel } from './principal';

// §8.4 — an org admin may view a transcript the owner did NOT share with the org
// by supplying a written justification. Keep it long enough to be meaningful and
// short enough to store inline in the audit row.
export const MIN_JUSTIFICATION_LENGTH = 10;
export const MAX_JUSTIFICATION_LENGTH = 1000;

/**
 * Trims and validates a free-text justification. Returns the cleaned string when
 * it is within bounds, or `null` when it is absent / too short / too long — in
 * which case the caller must deny the privileged access.
 */
export function normalizeJustification(raw: string | null | undefined): string | null {
  if (!raw) {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length < MIN_JUSTIFICATION_LENGTH || trimmed.length > MAX_JUSTIFICATION_LENGTH) {
    return null;
  }
  return trimmed;
}

/** What a decision says the caller must record. Never written by the decision itself. */
export type AuditIntent = {
  action: AuditAction;
  actorUserId: string;
  justification?: string | null;
  targetSessionId?: string | undefined;
  targetTeamId?: string | undefined;
  targetUserId?: string | undefined;
};

export type RequestMeta = {
  ip: string | null;
  userAgent: string | null;
  requestId?: string;
  /** mcp only: the tool that produced the row, recorded on the context row. */
  toolName?: string;
};

/** Thrown by the strict writer. Maps to `audit_unavailable` on mcp, 503 on web. */
export class AuditUnavailableError extends Error {
  override readonly name = 'AuditUnavailableError';
  readonly action: AuditAction;
  constructor(action: AuditAction, options?: { cause?: unknown }) {
    super(`audit write failed for ${action}`, options);
    this.action = action;
  }
}

export type AuditWriter = Pick<PrismaClient, 'auditLog'>;

export type AuditOptions = {
  /** Called with the cause when a best-effort write fails (the writer itself never throws). */
  onError?: (err: unknown, intent: AuditIntent) => void;
};

/**
 * The row for one intent. Web rows are exactly the legacy shape (no context row);
 * an mcp row also nests an `AuditLogContext` create so the two are inserted
 * atomically and the subject's feed can say which client acted.
 */
function auditData(i: AuditIntent, meta: RequestMeta, ch: Channel) {
  const base = {
    ...i,
    ip: meta.ip,
    justification: i.justification ?? null,
    targetSessionId: i.targetSessionId ?? null,
    targetTeamId: i.targetTeamId ?? null,
    targetUserId: i.targetUserId ?? null,
    userAgent: meta.userAgent,
  };
  if (ch.kind === 'web') {
    return base;
  }
  return {
    ...base,
    context: {
      create: {
        channel: 'MCP',
        clientId: ch.clientId,
        requestId: meta.requestId ?? null,
        tokenJti: ch.jti,
        toolName: meta.toolName ?? null,
      },
    },
  };
}

/**
 * Best-effort write. NEVER throws: returns `true` when the row was persisted,
 * `false` when the insert failed. Use for low-stakes audit-on-render; high-stakes
 * reads use {@link writeAuditStrict} and fail closed.
 */
export async function writeAudit(
  db: AuditWriter,
  i: AuditIntent,
  meta: RequestMeta,
  ch: Channel,
  opts: AuditOptions = {},
): Promise<boolean> {
  try {
    await db.auditLog.create({ data: auditData(i, meta, ch) });
    return true;
  } catch (err) {
    try {
      opts.onError?.(err, i);
    } catch {
      // a failing logger must not turn a best-effort write into a throw
    }
    return false;
  }
}

/** Fail-closed write: awaits the row and throws {@link AuditUnavailableError} on failure. */
export async function writeAuditStrict(
  db: AuditWriter,
  i: AuditIntent,
  meta: RequestMeta,
  ch: Channel,
): Promise<void> {
  try {
    await db.auditLog.create({ data: auditData(i, meta, ch) });
  } catch (err) {
    throw new AuditUnavailableError(i.action, { cause: err });
  }
}

/**
 * In-transaction write: `tx` is the caller's `$transaction` client, so a failure
 * propagates and rolls the data change back with it (no swallow, no wrapping).
 */
export async function auditInTx(
  tx: AuditWriter,
  i: AuditIntent,
  meta: RequestMeta,
  ch: Channel,
): Promise<void> {
  await tx.auditLog.create({ data: auditData(i, meta, ch) });
}
