// PR rollup computation. Lives in packages/db (not apps/github-app) because two
// writers need it: the webhook merge path and the web app's manual link/unlink
// action — both must produce identical rollups.
import { Prisma, type PrismaClient } from './generated/client/client';

type RollupDb = Pick<
  PrismaClient,
  'pRCheckRun' | 'sessionPRLink' | 'session' | 'pRRollup' | 'pullRequest'
>;

/**
 * GitHub check conclusions that count as a CI failure. `cancelled` and `stale`
 * are not here: they say nothing about the code (a superseded run is cancelled).
 */
export const FAILING_CHECK_CONCLUSIONS = [
  'failure',
  'action_required',
  'timed_out',
  'startup_failure',
];

/** Number of failing check runs recorded for a PR: the value of `check_failures_count`. */
export async function countFailedChecks(
  db: Pick<PrismaClient, 'pRCheckRun'>,
  repoId: string,
  prNumber: number,
): Promise<number> {
  return db.pRCheckRun.count({
    where: { conclusion: { in: FAILING_CHECK_CONCLUSIONS }, prNumber, repoId },
  });
}

// Minimal shapes for what we access (avoids implicit-any when generated client is absent)
type SessionPRLinkRow = { sessionId: string };
type SessionRow = {
  endedAt: Date | null;
  permissionDenyCount: number;
  startedAt: Date;
  toolCallCount: number;
  toolErrorCount: number;
  totalCostUsd: { toString(): string } | number | string;
  totalInputTokens: { toString(): string } | number | string;
  totalOutputTokens: { toString(): string } | number | string;
  userId: string;
};

export type RollupResult = {
  contributorCount: number;
  sessionCount: number;
  totalCostUsd: number;
};

export async function computePRRollup(
  db: RollupDb,
  repoId: string,
  prNumber: number,
): Promise<RollupResult> {
  const links = (await db.sessionPRLink.findMany({
    where: { prNumber, repoId },
  })) as SessionPRLinkRow[];
  const sessionIds = links.map((l) => l.sessionId);

  const sessions: SessionRow[] =
    sessionIds.length > 0
      ? ((await db.session.findMany({
          where: { sessionId: { in: sessionIds } },
        })) as SessionRow[])
      : [];

  const contributorIds = [...new Set(sessions.map((s) => s.userId))];
  const totalCostUsd = sessions.reduce((sum, s) => sum + Number(s.totalCostUsd), 0);
  const totalInputTokens = sessions.reduce((sum, s) => sum + Number(s.totalInputTokens), 0);
  const totalOutputTokens = sessions.reduce((sum, s) => sum + Number(s.totalOutputTokens), 0);
  const totalToolCalls = sessions.reduce((sum, s) => sum + s.toolCallCount, 0);
  const totalToolErrors = sessions.reduce((sum, s) => sum + s.toolErrorCount, 0);
  const totalPermissionDenies = sessions.reduce((sum, s) => sum + s.permissionDenyCount, 0);

  const endedSessions = sessions.filter(
    (s): s is SessionRow & { endedAt: Date } => s.endedAt !== null,
  );
  const totalActiveSeconds =
    endedSessions.length > 0
      ? endedSessions.reduce((sum, s) => {
          const secs = (s.endedAt.getTime() - s.startedAt.getTime()) / 1000;
          return sum + secs;
        }, 0)
      : null;

  const startedAts = sessions.map((s) => s.startedAt).sort((a, b) => a.getTime() - b.getTime());
  const firstSessionAt = startedAts[0] ?? null;
  // Use endedAt when available so lastSessionAt reflects actual work end, not session start.
  const sessionEndTimes = sessions
    .map((s) => s.endedAt ?? s.startedAt)
    .sort((a, b) => a.getTime() - b.getTime());
  const lastSessionAt = sessionEndTimes[sessionEndTimes.length - 1] ?? null;

  const pr = await db.pullRequest.findUnique({
    where: { repoId_prNumber: { prNumber, repoId } },
  });
  const loc = pr ? (pr.linesAdded ?? 0) + (pr.linesRemoved ?? 0) : 0;
  const costPerLoc = loc > 0 ? totalCostUsd / loc : null;

  // CI normally finishes before the merge that creates this row, so the count has
  // to be read here: the check_run webhook had no rollup to write it to.
  const checkFailuresCount = await countFailedChecks(db, repoId, prNumber);

  await db.pRRollup.upsert({
    create: {
      checkFailuresCount,
      contributingSessionIds: sessionIds,
      contributingUserIds: contributorIds,
      costPerLoc,
      firstSessionAt,
      lastSessionAt,
      prNumber,
      repoId,
      totalActiveSeconds: totalActiveSeconds !== null ? Math.round(totalActiveSeconds) : null,
      totalCostUsd,
      totalInputTokens: BigInt(totalInputTokens),
      totalOutputTokens: BigInt(totalOutputTokens),
      totalPermissionDenies,
      totalToolCalls,
      totalToolErrors,
    },
    update: {
      checkFailuresCount,
      computedAt: new Date(),
      contributingSessionIds: sessionIds,
      contributingUserIds: contributorIds,
      costPerLoc,
      firstSessionAt,
      lastSessionAt,
      totalActiveSeconds: totalActiveSeconds !== null ? Math.round(totalActiveSeconds) : null,
      totalCostUsd,
      totalInputTokens: BigInt(totalInputTokens),
      totalOutputTokens: BigInt(totalOutputTokens),
      totalPermissionDenies,
      totalToolCalls,
      totalToolErrors,
    },
    where: { repoId_prNumber: { prNumber, repoId } },
  });

  return { contributorCount: contributorIds.length, sessionCount: sessions.length, totalCostUsd };
}

/**
 * PRs whose stored rollup no longer matches the rows it is derived from (or
 * that merged without getting one).
 *
 * A rollup is computed at merge, but its inputs keep moving: the session that
 * ran `gh pr merge` is still spending, a queued hook flushes late, ingest links
 * a session afterwards. Comparing values, rather than timestamps, is deliberate:
 * a late event carries the developer's clock, so `last_event_at` can be older
 * than `computed_at` for work the rollup has never seen.
 *
 * `mergedSince` bounds the walk for the frequent pass; omit it to check all.
 */
export async function findStalePRRollups(
  db: Pick<PrismaClient, '$queryRaw'>,
  mergedSince?: Date,
): Promise<{ prNumber: number; repoId: string }[]> {
  const window = mergedSince
    ? Prisma.sql`AND (pr.merged_at IS NULL OR pr.merged_at >= ${mergedSince})`
    : Prisma.empty;
  // run-kind-exempt: this must see exactly the sessions computePRRollup sums, and
  // that takes every linked session. A filter here would report permanent drift.
  // The tolerances absorb the rounding between NUMERIC/microseconds and JS.
  return db.$queryRaw<{ prNumber: number; repoId: string }[]>(Prisma.sql`
    SELECT pr.repo_id AS "repoId", pr.pr_number AS "prNumber"
    FROM pull_requests pr
    LEFT JOIN pr_rollups r ON r.repo_id = pr.repo_id AND r.pr_number = pr.pr_number
    CROSS JOIN LATERAL (
      SELECT
        COALESCE(ARRAY_AGG(s.session_id::text), '{}')              AS session_ids,
        COALESCE(SUM(s.total_cost_usd), 0)                         AS cost,
        COALESCE(SUM(s.total_input_tokens), 0)                     AS input_tokens,
        COALESCE(SUM(s.total_output_tokens), 0)                    AS output_tokens,
        COALESCE(SUM(s.tool_call_count), 0)                        AS tool_calls,
        COALESCE(SUM(s.tool_error_count), 0)                       AS tool_errors,
        COALESCE(SUM(s.permission_deny_count), 0)                  AS denies,
        SUM(EXTRACT(EPOCH FROM (s.ended_at - s.started_at)))       AS active_seconds,
        MAX(COALESCE(s.ended_at, s.started_at))                    AS last_session_at
      FROM session_pr_links l
      -- run-kind-exempt: see above, same population as computePRRollup.
      JOIN sessions s ON s.session_id = l.session_id
      WHERE l.repo_id = pr.repo_id AND l.pr_number = pr.pr_number
    ) a
    CROSS JOIN LATERAL (
      SELECT COUNT(*) AS failures
      FROM pr_check_runs cr
      WHERE cr.repo_id = pr.repo_id AND cr.pr_number = pr.pr_number
        AND cr.conclusion IN (${Prisma.join(FAILING_CHECK_CONCLUSIONS)})
    ) c
    WHERE (r.repo_id IS NOT NULL OR pr.state = 'MERGED')
      ${window}
      AND (
        r.repo_id IS NULL
        OR NOT (r.contributing_session_ids @> a.session_ids
                AND a.session_ids @> r.contributing_session_ids)
        OR ABS(COALESCE(r.total_cost_usd, 0) - a.cost) > 0.000001
        OR COALESCE(r.total_input_tokens, 0) <> a.input_tokens
        OR COALESCE(r.total_output_tokens, 0) <> a.output_tokens
        OR COALESCE(r.total_tool_calls, 0) <> a.tool_calls
        OR COALESCE(r.total_tool_errors, 0) <> a.tool_errors
        OR COALESCE(r.total_permission_denies, 0) <> a.denies
        OR (r.total_active_seconds IS NULL) <> (a.active_seconds IS NULL)
        OR ABS(r.total_active_seconds - a.active_seconds) > 5
        OR (r.last_session_at IS NULL) <> (a.last_session_at IS NULL)
        OR ABS(EXTRACT(EPOCH FROM (r.last_session_at - a.last_session_at))) > 1
        OR r.check_failures_count <> c.failures
      )
    ORDER BY pr.merged_at DESC NULLS LAST
  `);
}
