import { AuditAction, type AuditParams, writeAuditLog } from '@/lib/audit';

/**
 * Audits an org transcript search before its excerpts are shown.
 *
 * An excerpt is transcript content, so showing one to an org admin is a transcript
 * view of its owner (DESIGN_DOC §8.3). The page rendered them with no audit row at
 * all, while the MCP tool over the same query wrote one per session: a search for a
 * colleague's name left nothing in that colleague's audit feed.
 *
 * One `VIEW_TRANSCRIPT` row per distinct session, as the MCP tool writes. The
 * viewer's own sessions are skipped, since reading your own transcript is not a
 * privileged read. Returns false if any row could not be written; the caller must
 * then show no excerpts (fail closed, like the transcript routes).
 */
export async function auditTranscriptSearch(
  actorUserId: string,
  results: readonly { ownerUserId: string; sessionId: string }[],
  write: (params: AuditParams) => Promise<boolean> = writeAuditLog,
): Promise<boolean> {
  const owners = new Map<string, string>();
  for (const r of results) {
    if (r.ownerUserId !== actorUserId) {
      owners.set(r.sessionId, r.ownerUserId);
    }
  }
  const written = await Promise.all(
    [...owners].map(([targetSessionId, targetUserId]) =>
      write({
        action: AuditAction.VIEW_TRANSCRIPT,
        actorUserId,
        targetSessionId,
        targetUserId,
      }),
    ),
  );
  return written.every(Boolean);
}
