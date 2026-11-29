import type { DiffValue, ToolCtx } from '../../registry';
import { asUntrusted, McpToolError } from '../../registry';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ids reach `::uuid` columns, so a malformed one must be refused before the database sees it. */
export function requireUuid(value: string, what: string): string {
  if (!UUID_RE.test(value)) {
    throw new McpToolError('invalid_input', `${what} must be a UUID.`);
  }
  return value;
}

/** Recorded or caller-supplied text in a preview diff is always marked untrusted. */
export function ut(value: string | null | undefined): DiffValue {
  return value === null || value === undefined ? null : asUntrusted(value);
}

export const OWN_SESSION_REASON = 'own session by id, ownership checked inline';

/**
 * The caller's own session, or `not_found` (never "forbidden", so another user's session
 * id is indistinguishable from a missing one). The domain action re-checks ownership
 * inside its transaction; this is the preview/before-image side of the same rule.
 */
export async function ownSession(
  ctx: ToolCtx,
  sessionId: string,
  opts: { allRuns?: boolean } = {},
): Promise<{ repoId: string | null }> {
  requireUuid(sessionId, 'session_id');
  const db = opts.allRuns ? ctx.allRunsDb(OWN_SESSION_REASON) : ctx.db;
  const row = await db.session.findFirst({
    select: { repoId: true, sessionId: true },
    where: { sessionId, userId: ctx.principal.userId },
  });
  if (!row) {
    throw new McpToolError('not_found', 'Session not found.');
  }
  return { repoId: row.repoId ?? null };
}
