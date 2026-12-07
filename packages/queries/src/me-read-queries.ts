import { getPrisma } from './db';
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

export type OwnAuditEntry = {
  action: string;
  actorDisplayName: string | null;
  /** Null for a system-written row (no actor recorded). */
  actorUserId: string | null;
  id: string;
  justification: string | null;
  targetSessionId: string | null;
  ts: Date;
  /** The MCP client's registered name, when the row was written over MCP. */
  via: string | null;
};

/**
 * Audit rows where the caller is the SUBJECT (`target_user_id`), newest first: the same rows
 * the web `/me/settings/audit` page shows, including system-written rows with no actor (null
 * `actorUserId`). `offset`/`limit` are the paging; one extra row is read to say whether more follow.
 */
export async function listOwnAuditLog(
  userId: string,
  offset: number,
  limit: number,
): Promise<{ hasMore: boolean; rows: OwnAuditEntry[] }> {
  const prisma = getPrisma();
  const rows = await prisma.auditLog.findMany({
    include: {
      actor: { select: { displayName: true, githubLogin: true } },
      context: { select: { channel: true, clientId: true } },
    },
    orderBy: [{ ts: 'desc' }, { id: 'desc' }],
    skip: offset,
    take: limit + 1,
    where: { targetUserId: userId },
  });
  const page = rows.slice(0, limit);
  const clientIds = [
    ...new Set(
      page.flatMap((r) =>
        r.context?.channel === 'MCP' && r.context.clientId ? [r.context.clientId] : [],
      ),
    ),
  ];
  const clients =
    clientIds.length === 0
      ? []
      : await prisma.oAuthClient.findMany({
          select: { clientName: true, id: true },
          where: { id: { in: clientIds } },
        });
  const clientName = new Map(clients.map((c) => [c.id, c.clientName]));
  return {
    hasMore: rows.length > limit,
    rows: page.map((r) => ({
      action: r.action,
      actorDisplayName: r.actor?.displayName ?? r.actor?.githubLogin ?? null,
      actorUserId: r.actorUserId,
      id: r.id.toString(),
      justification: r.justification,
      targetSessionId: r.targetSessionId,
      ts: r.ts,
      via:
        r.context?.channel === 'MCP'
          ? (clientName.get(r.context.clientId ?? '') ?? r.context.clientId ?? null)
          : null,
    })),
  };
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
