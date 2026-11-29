import type { AccessGrant, Prisma } from '@ai-agents-observability/db';

import { getAllRunsPrisma, getPrisma } from '../db';

// Page reads for `/admin/*` lists, extracted verbatim from the `page.tsx` files
// that used to inline them.

/** The 100 most recent access grants, newest request first. */
export function listAccessGrants(): Promise<AccessGrant[]> {
  return getPrisma().accessGrant.findMany({
    orderBy: { requestedAt: 'desc' },
    take: 100,
  });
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
    select: { displayName: true; githubLogin: true; id: true; orgRole: true };
  }>[]
> {
  return getPrisma().user.findMany({
    orderBy: [{ orgRole: 'asc' }, { githubLogin: 'asc' }],
    select: { displayName: true, githubLogin: true, id: true, orgRole: true },
    take: 500,
    where: { deactivatedAt: null },
  });
}

/** Teams with their active members, for the team-roles admin page. */
export function listTeamsWithActiveMembers(): Promise<
  Prisma.TeamGetPayload<{
    include: {
      members: {
        include: { user: { select: { displayName: true; githubLogin: true; id: true } } };
      };
    };
  }>[]
> {
  return getPrisma().team.findMany({
    include: {
      members: {
        include: { user: { select: { displayName: true, githubLogin: true, id: true } } },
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
