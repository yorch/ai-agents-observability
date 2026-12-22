import { type AccessGrant, type AuthToken, Prisma } from '@ai-agents-observability/db';

import {
  type GrantScope,
  parseRubricOutcome,
  parseRubricShape,
  SCORERS,
} from '@ai-agents-observability/schemas';

import { getAllRunsPrisma, getPrisma } from '../db';
import { readScores } from '../scores';
import { SESSIONS_PAGE_SIZE, type SessionRow, toSessionRow } from '../sessions-queries';
import { type AccessGrantParties, describeAccessGrants } from './admin';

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
    grantee: { displayName: string | null; email: string | null; githubLogin: string | null };
    granteeUserId: string;
    id: string;
    justification: string;
    scope: GrantScope;
  }[]
> {
  return getPrisma().accessGrant.findMany({
    orderBy: { expiresAt: 'asc' },
    select: {
      expiresAt: true,
      grantedByUserId: true,
      grantee: { select: { displayName: true, email: true, githubLogin: true } },
      granteeUserId: true,
      id: true,
      justification: true,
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

export type SharingGrant = AccessGrant & { parties: AccessGrantParties };

export type SharingOverview = {
  /** Access an administrator approved to the caller's sessions, newest first, ended ones too. */
  accessToMyData: SharingGrant[];
  /** What the caller asked an administrator for. `parties.owner` is null until it was approved. */
  myRequests: SharingGrant[];
  /** Live shares the caller made of their own sessions. */
  sharedByMe: SharingGrant[];
  /** Live shares other people made to the caller. */
  sharedWithMe: SharingGrant[];
};

const NO_PARTIES: AccessGrantParties = {
  approver: null,
  owner: null,
  requester: null,
  session: null,
};

/**
 * Everything the caller may know about access grants: those they hold, those they gave and those
 * on their own data. A grant made by the session's owner is a share; any other one was asked for
 * and approved by an administrator.
 */
export async function getSharingOverview(userId: string): Promise<SharingOverview> {
  const db = getPrisma();
  const live = { expiresAt: { gt: new Date() }, grantedAt: { not: null }, revokedAt: null };
  // run-kind-exempt: grants on the caller's own sessions, whatever kind of run they were.
  const onMyData = Prisma.sql`
    SELECT g.id::text AS id FROM access_grants g
    LEFT JOIN sessions s ON g.scope = 'SINGLE_SESSION' AND s.session_id = g.target_session_id
    WHERE g.granted_at IS NOT NULL
      AND g.granted_by_user_id IS DISTINCT FROM ${userId}::uuid
      AND ((g.scope = 'USER_SESSIONS' AND g.target_user_id = ${userId}::uuid)
        OR s.user_id = ${userId}::uuid)
    ORDER BY g.granted_at DESC LIMIT 100`;
  const [held, liveHeld, given, aboutMe] = await Promise.all([
    db.accessGrant.findMany({
      orderBy: { requestedAt: 'desc' },
      take: 100,
      where: { granteeUserId: userId },
    }),
    // Read apart, so a live one is never past the newest 100.
    db.accessGrant.findMany({
      orderBy: { expiresAt: 'asc' },
      where: { ...live, granteeUserId: userId },
    }),
    db.accessGrant.findMany({
      orderBy: { expiresAt: 'asc' },
      where: { ...live, grantedByUserId: userId, scope: 'SINGLE_SESSION' },
    }),
    db.$queryRaw<{ id: string }[]>(onMyData).then((ids) =>
      db.accessGrant.findMany({
        orderBy: { grantedAt: 'desc' },
        where: { id: { in: ids.map((r) => r.id) } },
      }),
    ),
  ]);
  const mine = [...new Map([...liveHeld, ...held].map((g) => [g.id, g])).values()];
  const parties = await describeAccessGrants([...mine, ...given, ...aboutMe]);
  const withParties = (g: AccessGrant): SharingGrant => ({
    ...g,
    parties: parties.get(g.id) ?? NO_PARTIES,
  });
  const isShare = (g: SharingGrant) =>
    g.scope === 'SINGLE_SESSION' &&
    g.parties.owner !== null &&
    g.grantedByUserId === g.parties.owner.id;
  const heldGrants = mine.map(withParties);
  const liveIds = new Set(liveHeld.map((g) => g.id));
  return {
    accessToMyData: aboutMe.map(withParties),
    myRequests: heldGrants
      .filter((g) => !isShare(g))
      .map((g) => (g.grantedAt ? g : { ...g, parties: { ...NO_PARTIES } })),
    sharedByMe: given.map(withParties).filter((g) => g.parties.owner?.id === userId),
    sharedWithMe: heldGrants.filter((g) => isShare(g) && liveIds.has(g.id)),
  };
}

/** A live person-wide grant the caller holds, with whose sessions it opens. Null otherwise. */
export async function getOwnUserGrant(
  userId: string,
  grantId: string,
): Promise<SharingGrant | null> {
  const grant = await getPrisma().accessGrant.findFirst({
    where: {
      expiresAt: { gt: new Date() },
      grantedAt: { not: null },
      granteeUserId: userId,
      id: grantId,
      revokedAt: null,
      scope: 'USER_SESSIONS',
    },
  });
  if (!grant) {
    return null;
  }
  const parties = (await describeAccessGrants([grant])).get(grant.id);
  return parties?.owner ? { ...grant, parties } : null;
}

/** The sessions a person-wide grant opens: all of that person's, as `grantCovers` decides. */
export async function listGrantedSessions(
  ownerUserId: string,
  page: number,
): Promise<{ sessions: SessionRow[]; total: number }> {
  // run-kind-exempt: a person-wide grant opens CI and eval runs too, so the list shows them.
  const db = getAllRunsPrisma('the sessions a person-wide grant covers, whatever kind of run');
  const where = { userId: ownerUserId };
  const [total, rows] = await Promise.all([
    db.session.count({ where }),
    db.session.findMany({
      include: { repo: { select: { githubName: true, githubOwner: true } } },
      orderBy: [{ startedAt: 'desc' }, { sessionId: 'desc' }],
      skip: (page - 1) * SESSIONS_PAGE_SIZE,
      take: SESSIONS_PAGE_SIZE,
      where,
    }),
  ]);
  return { sessions: rows.map(toSessionRow), total };
}

/** The longest-lasting live grant that lets the caller open someone's session, if any. */
export async function getGrantForSession(
  userId: string,
  target: { ownerUserId: string; sessionId: string },
): Promise<{ expiresAt: Date; id: string; shared: boolean; userWide: boolean } | null> {
  const g = await getPrisma().accessGrant.findFirst({
    orderBy: { expiresAt: 'desc' },
    where: {
      expiresAt: { gt: new Date() },
      grantedAt: { not: null },
      granteeUserId: userId,
      OR: [
        { scope: 'SINGLE_SESSION', targetSessionId: target.sessionId },
        { scope: 'USER_SESSIONS', targetUserId: target.ownerUserId },
      ],
      revokedAt: null,
    },
  });
  return g?.expiresAt
    ? {
        expiresAt: g.expiresAt,
        id: g.id,
        shared: g.grantedByUserId === target.ownerUserId,
        userWide: g.scope === 'USER_SESSIONS',
      }
    : null;
}

/** When the caller asked for their data to be deleted, while that is still pending. */
export async function getPendingDeletion(userId: string): Promise<Date | null> {
  const row = await getPrisma().deletionRequest.findFirst({
    orderBy: { id: 'asc' },
    select: { requestedAt: true },
    where: { processedAt: null, userId },
  });
  return row?.requestedAt ?? null;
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
