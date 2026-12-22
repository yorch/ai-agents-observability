import { isUuid } from '@ai-agents-observability/schemas';

import type { DiffValue, ToolCtx } from '../../registry';
import { asUntrusted, McpToolError } from '../../registry';

/** Ids reach `::uuid` columns, so a malformed one must be refused before the database sees it. */
export function requireUuid(value: string, what: string): string {
  if (!isUuid(value)) {
    throw new McpToolError(
      'invalid_input',
      `${what} must be a UUID, as returned by the list tools.`,
    );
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
    throw new McpToolError(
      'not_found',
      'Session not found. Use a session_id from me_list_sessions.',
    );
  }
  return { repoId: row.repoId ?? null };
}
