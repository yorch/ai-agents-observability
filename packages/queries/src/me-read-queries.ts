import { type AuditAction, Prisma } from '@ai-agents-observability/db';
import { auditUserRefs } from '@ai-agents-observability/schemas';

import { getAllRunsPrisma, getPrisma } from './db';
import { getUserEffectiveness } from './effectiveness-queries';
import {
  getMcpUsage,
  getToolPerf,
  getUserCacheSummary,
  getUserModelRouting,
} from './insights-queries';
import { getModelPolicies } from './model-policy';
import { buildRecommendations, type Recommendation } from './recommendations';
import { readScores } from './scores';

// Named own-data reads that the MCP `me_*` tools call. Each takes the caller's user id and
// scopes by it in the query; none returns another person's data.

export type OwnProfile = {
  displayName: string | null;
  email: string | null;
  orgRole: string;
  teams: { name: string; role: string; slug: string }[];
  userId: string;
};

/** The caller's identity and their active (not left) team memberships. Null when no such user. */
export async function getOwnProfile(userId: string): Promise<OwnProfile | null> {
  const prisma = getPrisma();
  const user = await prisma.user.findUnique({
    select: { displayName: true, email: true, id: true, orgRole: true },
    where: { id: userId },
  });
  if (!user) {
    return null;
  }
  const memberships = await prisma.teamMember.findMany({
    include: { team: { select: { githubSlug: true, name: true } } },
    orderBy: { teamId: 'asc' },
    where: { leftAt: null, userId },
  });
  return {
    displayName: user.displayName,
    email: user.email,
    orgRole: user.orgRole,
    teams: memberships.map((m) => ({
      name: m.team.name,
      role: m.roleInTeam,
      slug: m.team.githubSlug,
    })),
    userId: user.id,
  };
}

/** The fields `personLabel` picks a name from. */
export type AuditPerson = {
  displayName: string | null;
  email: string | null;
  githubLogin: string | null;
};

export type OwnAuditEntry = {
  action: AuditAction;
  /** Null for a system-written row (no actor recorded). */
  actor: AuditPerson | null;
  actorUserId: string | null;
  id: string;
  /** System-written text names people as `user:<id>`; resolve with `people`. */
  justification: string | null;
  /** The row is about one of the caller's own sessions. */
  ownSession: boolean;
  /** Someone other than the caller, e.g. who a session was shared with. */
  target: AuditPerson | null;
  targetSessionId: string | null;
  targetUserId: string | null;
  ts: Date;
  /** The MCP client's registered name, when an MCP client was involved. */
  via: string | null;
};

const AUDIT_PERSON = { displayName: true, email: true, githubLogin: true } as const;

/**
 * Which audit rows are about the caller: those that name them as the target, and those they wrote
 * about their own session. A share names its recipient as the target, so without the second half
 * its owner would never see it.
 */
function aboutCaller(userId: string): Prisma.Sql {
  // run-kind-exempt: ownership of the one session a row names, whatever kind of run it was.
  return Prisma.sql`(
    a.target_user_id = ${userId}::uuid
    OR (a.actor_user_id = ${userId}::uuid AND EXISTS (
      SELECT 1 FROM sessions s
      WHERE s.session_id = a.target_session_id AND s.user_id = ${userId}::uuid
    ))
  )`;
}

/**
 * The caller's audit feed, newest first: the web audit page and `me_get_audit_log` both read it.
 * System-written rows (null `actorUserId`) are included.
 */
export async function listOwnAuditLog(
  userId: string,
  opts: { action?: AuditAction; limit: number; offset: number; since?: Date },
): Promise<{ people: Map<string, AuditPerson>; rows: OwnAuditEntry[]; total: number }> {
  const prisma = getPrisma();
  const where = Prisma.sql`${aboutCaller(userId)}
    ${opts.action ? Prisma.sql`AND a.action = ${opts.action}::"AuditAction"` : Prisma.empty}
    ${opts.since ? Prisma.sql`AND a.ts >= ${opts.since}` : Prisma.empty}`;
  const [[count], ids] = await Promise.all([
    prisma.$queryRaw<{ n: number }[]>(Prisma.sql`
      SELECT COUNT(*)::int AS n FROM audit_log a WHERE ${where}`),
    prisma.$queryRaw<{ id: bigint }[]>(Prisma.sql`
      SELECT a.id FROM audit_log a WHERE ${where}
      ORDER BY a.ts DESC, a.id DESC LIMIT ${opts.limit} OFFSET ${opts.offset}`),
  ]);
  const rows = await prisma.auditLog.findMany({
    include: {
      actor: { select: AUDIT_PERSON },
      context: { select: { channel: true, clientId: true } },
      targetUser: { select: AUDIT_PERSON },
    },
    orderBy: [{ ts: 'desc' }, { id: 'desc' }],
    where: { id: { in: ids.map((r) => r.id) } },
  });

  const unique = (values: (string | null | undefined)[]) => [
    ...new Set(values.filter((v): v is string => Boolean(v))),
  ];
  const mentioned = unique(rows.flatMap((r) => auditUserRefs(r.justification ?? '')));
  const [clients, people, own] = await Promise.all([
    prisma.oAuthClient.findMany({
      select: { clientName: true, id: true },
      where: { id: { in: unique(rows.map((r) => r.context?.clientId)) } },
    }),
    prisma.user.findMany({
      select: { ...AUDIT_PERSON, id: true },
      where: { id: { in: mentioned } },
    }),
    // run-kind-exempt: which of the named sessions are the caller's own, whatever kind of run.
    getAllRunsPrisma('ownership of the sessions named by audit rows').session.findMany({
      select: { sessionId: true },
      where: { sessionId: { in: unique(rows.map((r) => r.targetSessionId)) }, userId },
    }),
  ]);
  const clientName = new Map(clients.map((c) => [c.id, c.clientName]));
  const ownIds = new Set(own.map((s) => s.sessionId));

  return {
    people: new Map(people.map(({ id, ...person }) => [id, person])),
    rows: rows.map((r) => ({
      action: r.action,
      actor: r.actor,
      actorUserId: r.actorUserId,
      id: r.id.toString(),
      justification: r.justification,
      ownSession: r.targetSessionId !== null && ownIds.has(r.targetSessionId),
      target: r.targetUserId === userId ? null : r.targetUser,
      targetSessionId: r.targetSessionId,
      targetUserId: r.targetUserId,
      ts: r.ts,
      via:
        r.context?.channel === 'MCP'
          ? (clientName.get(r.context.clientId ?? '') ?? r.context.clientId ?? null)
          : null,
    })),
    total: count?.n ?? 0,
  };
}

/** The actions that occur in the caller's audit feed, for its filter. */
export async function listOwnAuditActions(userId: string): Promise<AuditAction[]> {
  const rows = await getPrisma().$queryRaw<{ action: AuditAction }[]>(Prisma.sql`
    SELECT DISTINCT a.action::text AS action FROM audit_log a WHERE ${aboutCaller(userId)}`);
  return rows.map((r) => r.action);
}

/**
 * The coaching recommendations the web insights page shows, assembled from the same reads and
 * the same pure `buildRecommendations`.
 */
export async function getOwnRecommendations(
  userId: string,
  since: Date,
): Promise<Recommendation[]> {
  const [mcp, toolPerf, effectiveness, modelRouting, cacheSummary] = await Promise.all([
    getMcpUsage(userId, since),
    getToolPerf(userId, since),
    getUserEffectiveness(userId, { since }),
    getUserModelRouting(userId, since),
    getUserCacheSummary(userId, since),
  ]);
  const policies = await getModelPolicies(modelRouting.map((r) => r.agentType));
  return buildRecommendations({
    cacheSummary,
    mcp,
    modelRouting,
    policies,
    scoredSessionCount: effectiveness.scoredSessionCount,
    sources: effectiveness.sources,
    toolPerf,
  });
}

/**
 * The newest-version numeric score per scorer on one session, for its owner. `readScores`
 * re-proves ownership for judge rows; callers still pass only a session they own.
 */
export async function listOwnSessionScores(
  userId: string,
  sessionId: string,
): Promise<{ name: string; value: number | null }[]> {
  const rows = await readScores(
    { subjectIds: [sessionId], subjectType: 'SESSION' },
    { kind: 'owner', ownerUserId: userId },
  );
  const seen = new Set<string>();
  const out: { name: string; value: number | null }[] = [];
  // `readScores` orders newest scorer version first, so the first row per name is the current one.
  for (const r of rows) {
    if (!seen.has(r.scorerName)) {
      seen.add(r.scorerName);
      out.push({ name: r.scorerName, value: r.value });
    }
  }
  return out;
}
