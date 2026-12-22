import { AuditAction, type Prisma } from '@ai-agents-observability/db';

import { getAllRunsPrisma, getPrisma } from '../db';
import { type Held, holdBack } from '../small-groups';

// Page reads for `/org/*`, extracted verbatim from the `page.tsx` files that
// used to inline them.

/** Every team with its count of active members. */
export function listTeamsWithMemberCounts(): Promise<
  Prisma.TeamGetPayload<{
    include: {
      _count: { select: { members: { where: { leftAt: null; user: { deactivatedAt: null } } } } };
    };
  }>[]
> {
  return getPrisma().team.findMany({
    include: {
      _count: {
        select: { members: { where: { leftAt: null, user: { deactivatedAt: null } } } },
      },
    },
    orderBy: { name: 'asc' },
  });
}

/** The teams `userId` is an active member of, with their role in each. */
export function listActiveTeamMemberships(userId: string): Promise<
  Prisma.TeamMemberGetPayload<{
    select: { roleInTeam: true; team: { select: { githubSlug: true; name: true } } };
  }>[]
> {
  return getPrisma().teamMember.findMany({
    select: { roleInTeam: true, team: { select: { githubSlug: true, name: true } } },
    take: 100,
    where: { leftAt: null, userId },
  });
}

/** Privileged-access counters for the governance report. */
export async function getGovernanceAccessCounts(since: Date, now: Date) {
  const db = getPrisma();
  const [transcriptViews, grantsApproved, activeGrants, pendingGrants] = await Promise.all([
    db.auditLog.count({ where: { action: AuditAction.VIEW_TRANSCRIPT, ts: { gte: since } } }),
    db.auditLog.count({ where: { action: AuditAction.GRANT_APPROVED, ts: { gte: since } } }),
    db.accessGrant.count({
      where: { expiresAt: { gt: now }, grantedAt: { not: null }, revokedAt: null },
    }),
    db.accessGrant.count({ where: { grantedAt: null, revokedAt: null } }),
  ]);
  return { activeGrants, grantsApproved, pendingGrants, transcriptViews };
}

/** Privileged-view and export audit counters for the security page. */
export async function getSecurityAuditCounts(since: Date) {
  const db = getPrisma();
  const [transcriptViews, sessionViews, exports] = await Promise.all([
    db.auditLog.count({ where: { action: AuditAction.VIEW_TRANSCRIPT, ts: { gte: since } } }),
    db.auditLog.count({ where: { action: AuditAction.VIEW_SESSION, ts: { gte: since } } }),
    db.auditLog.count({
      where: {
        action: { in: [AuditAction.EXPORT_TEAM, AuditAction.EXPORT_ORG] },
        ts: { gte: since },
      },
    }),
  ]);
  return { exports, sessionViews, transcriptViews };
}

const orgVisibleSession = {
  user: {
    deactivatedAt: null,
    OR: [{ visibilityPolicy: { shareMetadataWithOrg: true } }, { visibilityPolicy: null }],
  },
};

export type SearchCount = { count: number; name: string };

/**
 * How many searchable sessions each agent has, and each shape, for a reader who gets counts
 * and no sessions. Sessions without a shape are part of the agent counts, so they are the
 * remainder of the shapes.
 */
export async function getOrgSearchCounts(
  canViewIndividuals: boolean,
): Promise<{ agents: Held<SearchCount>; shapes: Held<SearchCount> }> {
  // run-kind-exempt: counts what org search finds, which includes CI runs (getOrgSearchFacets).
  const prisma = getAllRunsPrisma('search counts mirror the search scope');
  const groups = await prisma.session.groupBy({
    _count: { _all: true },
    by: ['agentType', 'shapeLabel', 'userId'],
    where: orgVisibleSession,
  });
  const by = (nameOf: (g: (typeof groups)[number]) => string | null) => {
    const rows = [...Map.groupBy(groups, nameOf)].map(([name, list]) => ({
      count: list.reduce((n, g) => n + g._count._all, 0),
      name,
      user_ids: list.map((g) => g.userId),
    }));
    return holdBack(
      rows.sort((a, b) => b.count - a.count),
      canViewIndividuals,
      ({ count, name }) => ({ count, name: name ?? '' }),
      { isRest: (r) => r.name === null, name: (r) => r.name ?? '' },
    );
  };
  return { agents: by((g) => g.agentType), shapes: by((g) => g.shapeLabel) };
}

/** Filter-dropdown facets for org search (teams, repos, models, shapes, agents). */
export async function getOrgSearchFacets(): Promise<{
  agentFacets: { _count: { _all: number }; agentType: string }[];
  models: { primaryModel: string | null }[];
  repos: { githubName: string; githubOwner: string; id: string }[];
  shapeFacets: { _count: { _all: number }; shapeLabel: string | null }[];
  teams: { githubSlug: string; id: string; name: string }[];
}> {
  // run-kind-exempt: these are the search *facets* — the counts beside each
  // filter option. They must match what the search itself can return, and
  // org search's run-kind scope is the caller's choice (see search-queries).
  const prisma = getAllRunsPrisma('search facet counts mirror the search scope');
  // Facet dropdowns must respect visibility: a user who opted out of org metadata
  // sharing must not surface their models/shapes/agents in the org facet lists.
  const [teams, repos, models, shapeFacets, agentFacets] = await Promise.all([
    prisma.team.findMany({
      orderBy: { name: 'asc' },
      select: { githubSlug: true, id: true, name: true },
      take: 100,
    }),
    prisma.repo.findMany({
      orderBy: { githubName: 'asc' },
      select: { githubName: true, githubOwner: true, id: true },
      take: 100,
    }),
    prisma.session.groupBy({
      by: ['primaryModel'],
      orderBy: { _count: { primaryModel: 'desc' } },
      take: 20,
      where: { ...orgVisibleSession, primaryModel: { not: null } },
    }),
    // Available effectiveness/agent facets, visibility-scoped (single GROUP BY each).
    prisma.session.groupBy({
      _count: { _all: true },
      by: ['shapeLabel'],
      where: { ...orgVisibleSession, shapeLabel: { not: null } },
    }),
    prisma.session.groupBy({
      _count: { _all: true },
      by: ['agentType'],
      where: orgVisibleSession,
    }),
  ]);
  return { agentFacets, models, repos, shapeFacets, teams };
}
