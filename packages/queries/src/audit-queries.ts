import type { PrismaClient } from '@ai-agents-observability/db';

// Named reads over `audit_log` / `audit_log_context` that a caller needs for a durable,
// restart-proof count. Neither table is `run_kind`-scoped.

type RawReader = Pick<PrismaClient, '$queryRaw'>;

/**
 * Distinct CALLS (request ids, not rows) of one tool by one actor, for one audit action,
 * since `since`. A call that wrote several audit rows (one per session returned) counts
 * once. A row whose context carries no request id cannot be grouped, so each counts as its
 * own call (the conservative direction for a cap).
 *
 * Cost: the planner uses `audit_log_actor_user_id_ts_idx` (actor, ts desc) to read only this
 * actor's rows in the window, then joins `audit_log_context` by its primary key. The scan is
 * bounded by what one actor wrote in the window (a cap-limited tool writes at most a handful
 * of rows per call). It throws when the count cannot be read; callers must fail closed.
 */
export async function countDistinctToolCalls(
  db: RawReader,
  args: { action: string; actorUserId: string; since: Date; toolName: string },
): Promise<number> {
  const rows = await db.$queryRaw<{ calls: bigint | number | string | null }[]>`
    SELECT (COUNT(DISTINCT c.request_id) + COUNT(*) FILTER (WHERE c.request_id IS NULL)) AS calls
    FROM audit_log a
    JOIN audit_log_context c ON c.audit_log_id = a.id
    WHERE a.actor_user_id = ${args.actorUserId}::uuid
      AND a.ts >= ${args.since}
      AND a.action = ${args.action}::"AuditAction"
      AND c.tool_name = ${args.toolName}`;
  const raw = Array.isArray(rows) ? rows[0]?.calls : undefined;
  const n = raw === null || raw === undefined ? Number.NaN : Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error('countDistinctToolCalls: no usable count returned');
  }
  return n;
}
