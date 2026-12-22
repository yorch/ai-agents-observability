import { Prisma, type PrismaClient } from '@ai-agents-observability/db';
import type { SessionDetail, SessionToolRow } from './sessions-queries';
import { getSession, getSessionToolBreakdown } from './sessions-queries';

// E2: Session comparison/diff — loads two sessions' details, tool breakdowns and
// PR outcomes for a side-by-side view. PURE data loading: it performs NO access
// check and writes NO audit row. The caller (web page, mcp handler) must already
// have resolved access and recorded the audit for each side; that orchestration
// lives with the caller (apps/web/src/lib/session-compare-queries.ts).

export type SessionOutcome = {
  prCiStatus: string | null;
  prNumber: number | null;
  prReviewDecision: string | null;
  prState: string | null;
  prMergedAt: Date | null;
  prRevertedAt: Date | null;
};

export type SessionComparisonSide = {
  detail: SessionDetail;
  outcome: SessionOutcome;
  tools: SessionToolRow[];
};

export type SessionComparison = {
  left: SessionComparisonSide;
  right: SessionComparisonSide;
};

export type SessionComparisonError = {
  error: string;
  status: number;
};

/** A session the caller has already been authorized to read. */
export type SessionRef = { ownerUserId: string; sessionId: string };

/** Fetch PR outcome fields for a session via session_pr_links → pull_requests. */
export async function getSessionOutcome(
  db: Pick<PrismaClient, '$queryRaw'>,
  sessionId: string,
): Promise<SessionOutcome> {
  const pr = await db.$queryRaw<
    {
      pr_ci_status: string | null;
      pr_merged_at: Date | null;
      pr_number: number | null;
      pr_review_decision: string | null;
      pr_reverted_at: Date | null;
      pr_state: string | null;
    }[]
  >(Prisma.sql`
    SELECT
      s.pr_number                          AS pr_number,
      s.pr_ci_status                       AS pr_ci_status,
      s.pr_review_decision                 AS pr_review_decision,
      pr.state::text                       AS pr_state,
      pr.merged_at                         AS pr_merged_at,
      pr.reverted_at                       AS pr_reverted_at
    FROM interactive_sessions s
    LEFT JOIN session_pr_links spl
      ON spl.session_id = s.session_id::uuid
    LEFT JOIN pull_requests pr
      ON pr.repo_id = spl.repo_id
     AND pr.pr_number = spl.pr_number
     AND spl.pr_number = s.pr_number
    WHERE s.session_id = ${sessionId}::uuid
    -- The session's own PR first: a later link to another PR must not hide its outcome.
    ORDER BY (spl.pr_number = s.pr_number) DESC NULLS LAST, spl.linked_at DESC NULLS LAST
    LIMIT 1
  `);

  const row = pr[0];
  return {
    prCiStatus: row?.pr_ci_status ?? null,
    prMergedAt: row?.pr_merged_at ?? null,
    prNumber: row?.pr_number ?? null,
    prRevertedAt: row?.pr_reverted_at ?? null,
    prReviewDecision: row?.pr_review_decision ?? null,
    prState: row?.pr_state ?? null,
  };
}

async function loadSide(
  db: Pick<PrismaClient, '$queryRaw'>,
  ref: SessionRef,
): Promise<SessionComparisonSide | SessionComparisonError> {
  const [detail, toolBreakdown] = await Promise.all([
    getSession(ref.ownerUserId, ref.sessionId),
    getSessionToolBreakdown(ref.ownerUserId, ref.sessionId),
  ]);
  if (!detail) {
    return { error: 'Session not found', status: 404 };
  }
  const outcome = await getSessionOutcome(db, ref.sessionId);
  return { detail, outcome, tools: toolBreakdown.tools };
}

/**
 * Loads both sides of a comparison for sessions the caller is already authorized
 * to read. Refuses a self-comparison (400) and reports a vanished session (404).
 */
export async function getSessionComparison(
  db: Pick<PrismaClient, '$queryRaw'>,
  ids: { left: SessionRef; right: SessionRef },
): Promise<SessionComparison | SessionComparisonError> {
  if (ids.left.sessionId === ids.right.sessionId) {
    return { error: 'Cannot compare a session with itself', status: 400 };
  }
  const [left, right] = await Promise.all([loadSide(db, ids.left), loadSide(db, ids.right)]);
  if ('error' in left) {
    return left;
  }
  if ('error' in right) {
    return right;
  }
  return { left, right };
}

// ── Diff helpers (pure, for the UI) ──────────────────────────────────────────

export type MetricDelta = {
  left: number | null;
  right: number | null;
  /** right − left, or null when either side is null. */
  delta: number | null;
};

export function metricDelta(left: number | null, right: number | null): MetricDelta {
  if (left === null || right === null) {
    return { delta: null, left, right };
  }
  return { delta: right - left, left, right };
}

export type ToolMixDiffRow = {
  leftCalls: number;
  leftErrors: number;
  rightCalls: number;
  rightErrors: number;
  toolCategory: string | null;
  toolName: string;
};

/** Join two sessions' tool rows by tool name, producing a diff table. */
export function diffToolMix(left: SessionToolRow[], right: SessionToolRow[]): ToolMixDiffRow[] {
  // Aggregate by toolName first, since getSessionToolBreakdown groups by
  // (tool_name, tool_category) and the same tool can appear with different
  // categories. Summing calls and errors avoids losing rows.
  function aggregate(rows: SessionToolRow[]): Map<string, SessionToolRow> {
    const byName = new Map<string, SessionToolRow>();
    for (const row of rows) {
      const existing = byName.get(row.toolName);
      if (existing) {
        byName.set(row.toolName, {
          ...existing,
          callCount: existing.callCount + row.callCount,
          errorCount: existing.errorCount + row.errorCount,
          knownCount: existing.knownCount + row.knownCount,
        });
      } else {
        byName.set(row.toolName, { ...row });
      }
    }
    return byName;
  }

  const leftAgg = aggregate(left);
  const rightAgg = aggregate(right);
  const allNames = new Set([...leftAgg.keys(), ...rightAgg.keys()]);

  return [...allNames]
    .map((toolName) => {
      const l = leftAgg.get(toolName);
      const r = rightAgg.get(toolName);
      return {
        leftCalls: l?.callCount ?? 0,
        leftErrors: l?.errorCount ?? 0,
        rightCalls: r?.callCount ?? 0,
        rightErrors: r?.errorCount ?? 0,
        toolCategory: l?.toolCategory ?? r?.toolCategory ?? null,
        toolName,
      };
    })
    .sort((a, b) => b.leftCalls + b.rightCalls - (a.leftCalls + a.rightCalls));
}
