import type { AccessGrant, Prisma } from '@ai-agents-observability/db';

import { getAllRunsPrisma, getPrisma } from '../db';

// Page reads for `/admin/*` lists, extracted verbatim from the `page.tsx` files
// that used to inline them.

/**
 * Every pending access request, then the 100 most recent decided ones, newest
 * request first. Pending is not capped: an admin must be able to see each
 * request they can approve.
 */
export async function listAccessGrants(): Promise<AccessGrant[]> {
  const db = getPrisma();
  const pendingWhere = { grantedAt: null, revokedAt: null };
  const [pending, decided] = await Promise.all([
    db.accessGrant.findMany({ orderBy: { requestedAt: 'desc' }, where: pendingWhere }),
    db.accessGrant.findMany({
      orderBy: { requestedAt: 'desc' },
      take: 100,
      where: { NOT: pendingWhere },
    }),
  ]);
  return [...pending, ...decided];
}

/** One grant by id. */
export function getAccessGrant(id: string): Promise<AccessGrant | null> {
  return getPrisma().accessGrant.findUnique({ where: { id } });
}

const PERSON = {
  deactivatedAt: true,
  displayName: true,
  email: true,
  githubLogin: true,
  id: true,
  orgRole: true,
} satisfies Prisma.UserSelect;

export type GrantPerson = Prisma.UserGetPayload<{ select: typeof PERSON }>;

export type AccessGrantParties = {
  approver: GrantPerson | null;
  /** Null when the grant names a session or user that does not exist (any more). */
  owner: GrantPerson | null;
  requester: GrantPerson | null;
  session: { agentType: string; repo: string | null; startedAt: Date } | null;
};

/**
 * Who asks for access, whose data it is and which session, per grant id. It answers whether a
 * target exists, so a requester may be shown the owner only once the grant was approved.
 */
export async function describeAccessGrants(
  grants: AccessGrant[],
): Promise<Map<string, AccessGrantParties>> {
  const present = (ids: (string | null)[]) => [...new Set(ids.filter((id) => id !== null))];
  // run-kind-exempt: a grant names one session by id, whatever kind of run it was.
  const sessions = await getAllRunsPrisma(
    'lookup of the sessions named by grants',
  ).session.findMany({
    select: {
      agentType: true,
      repo: { select: { githubName: true, githubOwner: true } },
      sessionId: true,
      startedAt: true,
      userId: true,
    },
    where: { sessionId: { in: present(grants.map((g) => g.targetSessionId)) } },
  });
  const sessionById = new Map(sessions.map((s) => [s.sessionId, s]));
  const people = await getPrisma().user.findMany({
    select: PERSON,
    where: {
      id: {
        in: present([
          ...grants.flatMap((g) => [g.granteeUserId, g.grantedByUserId, g.targetUserId]),
          ...sessions.map((s) => s.userId),
        ]),
      },
    },
  });
  const personById = new Map(people.map((p) => [p.id, p]));
  const person = (id: string | null | undefined) => (id ? (personById.get(id) ?? null) : null);

  return new Map(
    grants.map((g) => {
      const s = g.targetSessionId ? sessionById.get(g.targetSessionId) : undefined;
      return [
        g.id,
        {
          approver: person(g.grantedByUserId),
          owner: person(g.scope === 'SINGLE_SESSION' ? s?.userId : g.targetUserId),
          requester: person(g.granteeUserId),
          session: s
            ? {
                agentType: s.agentType,
                repo: s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : null,
                startedAt: s.startedAt,
              }
            : null,
        },
      ];
    }),
  );
}

/** Job configs and each job's latest run, for the jobs admin page. */
export async function getJobConfigsAndRecentRuns() {
  const db = getPrisma();
  const [configs, recentRuns] = await Promise.all([
    db.jobConfig.findMany({ orderBy: { jobName: 'asc' } }),
    db.jobRun.findMany({
      distinct: ['jobName'],
      orderBy: { startedAt: 'desc' },
      select: { finishedAt: true, jobName: true, startedAt: true, status: true },
    }),
  ]);
  return { configs, recentRuns };
}

/** Per-team retention overrides. */
export function listTeamRetention(): Promise<
  { githubSlug: string; id: string; name: string; retentionDays: number | null }[]
> {
  return getPrisma().team.findMany({
    orderBy: { name: 'asc' },
    select: { githubSlug: true, id: true, name: true, retentionDays: true },
  });
}

/** Active users and their org roles (capped at 500). */
export function listUsersForOrgRoles(): Promise<
  Prisma.UserGetPayload<{
    select: { displayName: true; email: true; githubLogin: true; id: true; orgRole: true };
  }>[]
> {
  return getPrisma().user.findMany({
    orderBy: [{ orgRole: 'asc' }, { githubLogin: 'asc' }],
    select: { displayName: true, email: true, githubLogin: true, id: true, orgRole: true },
    take: 500,
    where: { deactivatedAt: null },
  });
}

const MEMBER_USER = {
  deactivatedAt: true,
  displayName: true,
  email: true,
  githubLogin: true,
  id: true,
} satisfies Prisma.UserSelect;

/** Teams with their active members, for the team-roles admin page. */
export function listTeamsWithActiveMembers(): Promise<
  Prisma.TeamGetPayload<{
    include: {
      members: {
        include: { user: { select: typeof MEMBER_USER } };
      };
    };
  }>[]
> {
  return getPrisma().team.findMany({
    include: {
      members: {
        include: { user: { select: MEMBER_USER } },
        orderBy: { roleInTeam: 'asc' },
        where: { leftAt: null },
      },
    },
    orderBy: { name: 'asc' },
  });
}

/** Alert rules, channels, recent history and recent failed deliveries. */
export async function getAlertsAdminData() {
  const db = getPrisma();
  const [rules, channels, history, failures] = await Promise.all([
    db.alertRule.findMany({ orderBy: { name: 'asc' } }),
    db.alertChannelConfig.findMany({ orderBy: { createdAt: 'asc' } }),
    // Aggregate-only: rule name + severity + timestamps. NEVER the details JSONB.
    db.alertEvent.findMany({
      include: { rule: { select: { name: true } } },
      orderBy: { firedAt: 'desc' },
      take: 25,
    }),
    db.alertDeliveryLog.findMany({
      orderBy: { attemptedAt: 'desc' },
      take: 10,
      where: { success: false },
    }),
  ]);
  return { channels, failures, history, rules };
}

/** Per-agent session counts, last-seen and client-version mix for adapter health. */
export async function getAdapterHealthData() {
  // run-kind-exempt: adapter inventory is about the fleet, not about people —
  // "which agents are reporting at all" must count a CI runner's sessions too,
  // or a rollout that only runs in CI reads as an adapter that never shipped.
  const db = getAllRunsPrisma('adapter inventory counts every run, including CI');
  const now = new Date();
  const since24h = new Date(now.getTime() - 24 * 60 * 60 * 1000);
  const since7d = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const since30d = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

  const [counts7d, counts24h, crashes7d, lastSeenRows, versionRows] = await Promise.all([
    db.session.groupBy({
      _count: { _all: true },
      by: ['agentType'],
      where: { startedAt: { gte: since7d } },
    }),
    db.session.groupBy({
      _count: { _all: true },
      by: ['agentType'],
      where: { startedAt: { gte: since24h } },
    }),
    db.session.groupBy({
      _count: { _all: true },
      by: ['agentType'],
      where: { startedAt: { gte: since7d }, status: 'CRASHED' },
    }),
    db.session.groupBy({
      _max: { startedAt: true },
      by: ['agentType'],
    }),
    // Client version mix (last 30d): which CLI / agent versions are in the field.
    // COALESCE(agent_version, claude_code_version) — agent_version supersedes the
    // legacy per-session claude_code_version alias (DESIGN_DOC §5.2).
    // run-kind-exempt: fleet inventory (see above) — reads the base table on purpose.
    db.$queryRaw<{ agent_type: string; session_count: bigint; version: string | null }[]>`
      SELECT agent_type,
             COALESCE(agent_version, claude_code_version) AS version,
             COUNT(*) AS session_count
      FROM sessions
      WHERE started_at >= ${since30d}
      GROUP BY agent_type, COALESCE(agent_version, claude_code_version)
      ORDER BY agent_type, session_count DESC
    `,
  ]);
  return { counts7d, counts24h, crashes7d, lastSeenRows, versionRows };
}
