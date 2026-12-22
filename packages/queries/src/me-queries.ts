import { Prisma, toolCallsSql } from '@ai-agents-observability/db';
import { getPrisma } from './db';
import { getModelUsage } from './model-usage';
import { labelToolRows } from './tool-usage';

export type UsageSummary = {
  repoCount: number;
  sessionCount: number;
  totalCostUsd: number;
  totalHours: number;
};

export type ToolUsage = {
  callCount: number;
  toolName: string;
};

export type ModelMix = {
  costUsd: number;
  inputTokens: bigint;
  model: string;
  outputTokens: bigint;
  sessionCount: number;
  turns: number;
};

export type RecentSession = {
  costUsd: number;
  durationSeconds: number | null;
  endedAt: Date | null;
  repoName: string | null;
  sessionId: string;
  startedAt: Date;
  status: string;
};

export async function getUsageSummary(
  userId: string,
  since: Date,
  until?: Date,
): Promise<UsageSummary> {
  const prisma = getPrisma();
  const where: Prisma.SessionWhereInput = {
    // "My Agents" is a per-developer surface; CI and eval runs are not sessions
    // the human had, and their cost would land in this user's totals.
    runKind: 'INTERACTIVE',
    startedAt: {
      gte: since,
      ...(until ? { lt: until } : {}),
    },
    userId,
  };

  const agg = await prisma.session.aggregate({
    _count: { sessionId: true },
    _sum: { totalCostUsd: true },
    where,
  });

  const sessions = await prisma.session.findMany({
    select: {
      endedAt: true,
      repoId: true,
      startedAt: true,
    },
    where,
  });

  const uniqueRepos = new Set(sessions.map((s) => s.repoId).filter(Boolean));

  // Calculate total hours from session durations
  let totalMs = 0;
  for (const s of sessions) {
    if (s.endedAt) {
      totalMs += s.endedAt.getTime() - s.startedAt.getTime();
    }
  }

  return {
    repoCount: uniqueRepos.size,
    sessionCount: agg._count.sessionId,
    totalCostUsd: Number(agg._sum.totalCostUsd ?? 0),
    totalHours: totalMs / (1000 * 60 * 60),
  };
}

export async function getTopTools(userId: string, since: Date, limit = 5): Promise<ToolUsage[]> {
  const prisma = getPrisma();

  // Real per-tool breakdown from the events firehose, one row per call.
  const rows = await prisma.$queryRaw<
    { agent_type: string; call_count: bigint; tool_name: string }[]
  >(Prisma.sql`
    SELECT agent_type, tool_name, COUNT(*) AS call_count
    FROM ${toolCallsSql(Prisma.sql`
      user_id = ${userId}::uuid
      AND ts >= ${since}
    `)} c
    GROUP BY agent_type, tool_name
    ORDER BY call_count DESC
    LIMIT ${limit}
  `);

  return labelToolRows(rows);
}

export async function getModelMix(userId: string, since: Date): Promise<ModelMix[]> {
  const rows = await getModelUsage(Prisma.sql`s.user_id = ${userId}::uuid`, since);
  return rows.map((r) => ({
    costUsd: r.costUsd,
    inputTokens: BigInt(r.inputTokens),
    model: r.model,
    outputTokens: BigInt(r.outputTokens),
    sessionCount: r.sessionCount,
    turns: r.turns,
  }));
}

export async function getRecentSessions(userId: string, limit = 10): Promise<RecentSession[]> {
  const prisma = getPrisma();

  const sessions = await prisma.session.findMany({
    include: {
      repo: {
        select: { githubName: true, githubOwner: true },
      },
    },
    orderBy: { startedAt: 'desc' },
    take: limit,
    // Same population as the full session list (sessions-queries.listSessions).
    where: { runKind: 'INTERACTIVE', userId },
  });

  return sessions.map((s) => {
    const durationSeconds = s.endedAt
      ? Math.round((s.endedAt.getTime() - s.startedAt.getTime()) / 1000)
      : null;
    return {
      costUsd: Number(s.totalCostUsd),
      durationSeconds,
      endedAt: s.endedAt,
      repoName: s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : null,
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      status: s.status,
    };
  });
}
