import type { AccessGrant, AuthToken, Prisma } from '@ai-agents-observability/db';

import {
  type GrantScope,
  parseRubricOutcome,
  parseRubricShape,
  SCORERS,
} from '@ai-agents-observability/schemas';

import { getAllRunsPrisma, getPrisma } from '../db';
import { readScores } from '../scores';

// Page reads for `/me/*`, extracted verbatim from the `page.tsx` files that used
// to inline them. Same queries, same filters, same ordering.

/**
 * Unexpired, approved, unrevoked grants that open one session (the owner's share list): those on
 * the session itself and those on all of `ownerUserId`'s sessions. `grantedByUserId` is the owner
 * for a share they made, and an admin for an investigation grant, which the owner sees but cannot
 * revoke. A `USER_SESSIONS` grant is always the latter.
 */
export function listActiveSessionShares(
  sessionId: string,
  ownerUserId: string,
): Promise<
  {
    expiresAt: Date | null;
    grantedByUserId: string | null;
    grantee: { email: string | null; githubLogin: string | null };
    granteeUserId: string;
    id: string;
    scope: GrantScope;
  }[]
> {
  return getPrisma().accessGrant.findMany({
    orderBy: { expiresAt: 'asc' },
    select: {
      expiresAt: true,
      grantedByUserId: true,
      grantee: { select: { email: true, githubLogin: true } },
      granteeUserId: true,
      id: true,
      scope: true,
    },
    where: {
      expiresAt: { gt: new Date() },
      grantedAt: { not: null },
      OR: [
        { scope: 'SINGLE_SESSION', targetSessionId: sessionId },
        { scope: 'USER_SESSIONS', targetUserId: ownerUserId },
      ],
      revokedAt: null,
    },
  });
}

/** The owner's own feedback row on a session, if any. */
export function getOwnSessionFeedback(
  userId: string,
  sessionId: string,
): Promise<{ note: string | null; sentiment: string | null } | null> {
  return getPrisma().sessionFeedback.findUnique({
    select: { note: true, sentiment: true },
    where: { sessionId_userId: { sessionId, userId } },
  });
}

export type OwnSessionFeedbackDetail = {
  note: string | null;
  rubricShape: string | null;
  sentiment: string | null;
  taskOutcome: string | null;
};

/**
 * The owner's feedback on a session as one value: the thumbs and note from the feedback row,
 * and the two rubric answers from `scores` (their only store; see `submitSessionFeedback`).
 * Only the current rubric version's answers are returned, as the web form does. Null when the
 * owner has left nothing.
 */
export async function getOwnSessionFeedbackDetail(
  userId: string,
  sessionId: string,
): Promise<OwnSessionFeedbackDetail | null> {
  const [row, scores] = await Promise.all([
    getOwnSessionFeedback(userId, sessionId),
    readScores(
      {
        scorerNames: ['human_session_shape', 'human_task_outcome'],
        subjectIds: [sessionId],
        subjectType: 'SESSION',
      },
      { kind: 'owner', ownerUserId: userId },
    ),
  ]);
  const prior = (name: 'human_session_shape' | 'human_task_outcome') =>
    scores.find((r) => r.scorerName === name && r.scorerVersion === SCORERS[name].version)?.label ??
    null;
  const rubricShape = parseRubricShape(prior('human_session_shape') ?? '');
  const taskOutcome = parseRubricOutcome(prior('human_task_outcome') ?? '');
  if (!row && rubricShape === null && taskOutcome === null) {
    return null;
  }
  return {
    note: row?.note ?? null,
    rubricShape,
    sentiment: row?.sentiment ?? null,
    taskOutcome,
  };
}

/** PRs linked to a session, for the correlation panel. */
export function listSessionPRLinks(sessionId: string): Promise<
  Prisma.SessionPRLinkGetPayload<{
    select: {
      linkSource: true;
      prNumber: true;
      pullRequest: {
        select: {
          repo: { select: { githubName: true; githubOwner: true } };
          state: true;
          title: true;
        };
      };
    };
  }>[]
> {
  return getPrisma().sessionPRLink.findMany({
    orderBy: { prNumber: 'asc' },
    select: {
      linkSource: true,
      prNumber: true,
      pullRequest: {
        select: {
          repo: { select: { githubName: true, githubOwner: true } },
          state: true,
          title: true,
        },
      },
    },
    where: { sessionId },
  });
}

/** The caller's own access-grant requests, newest first. */
export function listOwnAccessGrants(userId: string): Promise<AccessGrant[]> {
  return getPrisma().accessGrant.findMany({
    orderBy: { requestedAt: 'desc' },
    take: 100,
    where: { granteeUserId: userId },
  });
}

/** The caller's HOOK tokens, newest first. */
export function listOwnHookTokens(userId: string): Promise<AuthToken[]> {
  return getPrisma().authToken.findMany({
    orderBy: { createdAt: 'desc' },
    where: { kind: 'HOOK', userId },
  });
}

/** Agent and shape facets beside a developer's own session filters. */
export async function getOwnSessionFacets(userId: string): Promise<{
  agentFacets: { agentType: string }[];
  shapeFacets: { shapeLabel: string | null }[];
}> {
  // run-kind-exempt: facet counts beside a developer's own session filters.
  // They must match what the list can show — and a developer's own CI runs are
  // theirs to see, even though they stay out of every aggregate.
  const facetDb = getAllRunsPrisma("own-data facet counts include the caller's own CI runs");
  const [agentFacets, shapeFacets] = await Promise.all([
    facetDb.session.groupBy({ by: ['agentType'], where: { userId } }),
    facetDb.session.groupBy({
      by: ['shapeLabel'],
      orderBy: { _count: { shapeLabel: 'desc' } },
      where: { shapeLabel: { not: null }, userId },
    }),
  ]);
  return { agentFacets, shapeFacets };
}
