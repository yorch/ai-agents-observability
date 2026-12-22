import { personLabel } from '@ai-agents-observability/access';
import type {
  SessionComparison,
  SessionComparisonError,
  SessionRef,
} from '@ai-agents-observability/queries/session-compare-queries';
import { getSessionComparison as loadSessionComparison } from '@ai-agents-observability/queries/session-compare-queries';
import { AuditAction, writeAuditLog } from './audit';
import { currentUser } from './auth';
import { getPrisma } from './prisma';
import { resolveOrgSessionAccess } from './roles';
import { getSession, getSessionOrgContext } from './sessions-queries';

// E2: Session comparison/diff. The pure data loading and diff helpers live in
// `@ai-agents-observability/queries/session-compare-queries`; this file keeps the
// web orchestration: currentUser + resolveOrgSessionAccess + writeAuditLog per
// side. Visibility is enforced per session via resolveOrgSessionAccess, the same
// gate the org session detail page uses.

export type {
  MetricDelta,
  SessionComparison,
  SessionComparisonError,
  SessionComparisonSide,
  SessionOutcome,
  ToolMixDiffRow,
} from '@ai-agents-observability/queries/session-compare-queries';
export { diffToolMix, metricDelta } from '@ai-agents-observability/queries/session-compare-queries';

/** Access-check and audit one side; returns the authorized ref or the HTTP-style error. */
async function authorizeSide(sessionId: string): Promise<SessionRef | SessionComparisonError> {
  const ctx = await getSessionOrgContext(sessionId);
  if (!ctx) {
    return { error: 'Session not found', status: 404 };
  }

  const user = await currentUser();
  if (!user) {
    return { error: 'Unauthorized', status: 401 };
  }

  const access = await resolveOrgSessionAccess(user, {
    ownerUserId: ctx.ownerUserId,
    sessionId,
  });
  if (!access) {
    return { error: 'Forbidden', status: 403 };
  }

  // Audit the privileged cross-user metadata view, like the session detail
  // page does. Fire-and-forget: the compare page shows metadata, not transcript
  // content, so a failed audit log should not block the page.
  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetSessionId: sessionId,
    targetUserId: ctx.ownerUserId,
  });

  return { ownerUserId: ctx.ownerUserId, sessionId };
}

export async function getSessionComparison(
  leftId: string,
  rightId: string,
): Promise<SessionComparison | SessionComparisonError> {
  if (leftId === rightId) {
    return { error: 'Cannot compare a session with itself', status: 400 };
  }

  const [left, right] = await Promise.all([authorizeSide(leftId), authorizeSide(rightId)]);

  if ('error' in left) {
    return left;
  }
  if ('error' in right) {
    return right;
  }

  return loadSessionComparison(getPrisma(), { left, right });
}

export type ComparePickSummary = {
  ownerLabel: string;
  repoName: string | null;
  startedAt: Date;
};

/**
 * One-line identity for a session already chosen as A or B in the compare
 * picker, so the choice stays visible when it is not among the recent rows.
 * Same gate as the comparison itself (resolveOrgSessionAccess); returns null
 * rather than an error so an inaccessible id is indistinguishable from a
 * missing one. Audited like `loadSessionSide`: getSessionOrgContext's contract
 * is that every cross-user drill-in writes a VIEW_SESSION row.
 */
export async function getComparePickSummary(sessionId: string): Promise<ComparePickSummary | null> {
  const user = await currentUser();
  if (!user) {
    return null;
  }
  const ctx = await getSessionOrgContext(sessionId);
  if (!ctx) {
    return null;
  }
  const access = await resolveOrgSessionAccess(user, {
    ownerUserId: ctx.ownerUserId,
    sessionId,
  });
  if (!access) {
    return null;
  }
  void writeAuditLog({
    action: AuditAction.VIEW_SESSION,
    actorUserId: user.id,
    targetSessionId: sessionId,
    targetUserId: ctx.ownerUserId,
  });
  const detail = await getSession(ctx.ownerUserId, sessionId);
  if (!detail) {
    return null;
  }
  return {
    ownerLabel: personLabel({ ...ctx, githubLogin: ctx.ownerLogin }),
    repoName: detail.repoName,
    startedAt: detail.startedAt,
  };
}
