import type { PrismaClient } from '@ai-agents-observability/db';
import { Prisma } from '@ai-agents-observability/db';
import {
  classifySessionShape,
  computeFrictionScore,
  SCORERS,
} from '@ai-agents-observability/schemas';
import type { Logger } from 'pino';

import { aggregateResponseLatency } from '../lib/response-latency';
import { scoreUpserts } from '../lib/scores';
import { type JobRawDb, withJobRun } from './job-run';

type DbWithRaw = JobRawDb;

type ToolRow = { call_count: bigint; tool_name: string };

type SessionEffRow = {
  ended_at: Date | null;
  interrupt_count: number;
  permission_deny_count: number;
  session_id: string;
  started_at: Date;
  status: string;
  tool_call_count: number;
  tool_error_count: number;
  user_message_count: number;
};

// Default page size for the historical backfill. Keeps each UPDATE bounded so the
// backfill never takes a table-wide lock on `sessions`.
const BACKFILL_BATCH_SIZE = 500;

// Nil UUID — the cursor seed; every real session_id sorts after it.
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Scores a batch of session rows: batch-fetches their PostToolUse tool histograms
 * in one query (avoids N+1), then writes `friction_score` + `shape_label` per
 * session. Shared by the nightly window job and the historical backfill. Returns
 * the number of rows updated.
 *
 * `shape_label` is the canonical "has this session been scored yet" marker:
 * `classifySessionShape` is total (always returns a label — worst case 'minimal'),
 * whereas `computeFrictionScore` legitimately returns NULL for low-data sessions.
 * The backfill's `shape_label IS NULL` filter therefore keeps re-runs
 * idempotent — a once-scored session never re-enters the candidate set even if its
 * friction score is (correctly) null.
 */
async function processEffectivenessBatch(
  db: DbWithRaw,
  sessions: SessionEffRow[],
  logger?: Logger,
): Promise<number> {
  const sessionIds = sessions.map((s) => s.session_id);
  // run-kind-exempt: per-session scoring. `sessions` is the exact batch this
  // function was handed by its caller (already selected upstream, e.g. by
  // shape_label IS NULL or a scores-table gap) — a CI or eval session's
  // friction score is a property of that session, so withholding it here would
  // make the row unexplainable rather than excluded from anything.
  const allHistograms = sessionIds.length
    ? await db.$queryRaw<(ToolRow & { session_id: string })[]>(Prisma.sql`
        SELECT session_id::text AS session_id, tool_name, COUNT(*) AS call_count
        FROM events
        WHERE session_id = ANY(${sessionIds}::uuid[])
          AND event_type = 'PostToolUse'
          AND tool_name IS NOT NULL
        GROUP BY session_id, tool_name
      `)
    : [];

  const histogramMap = new Map<string, ToolRow[]>();
  for (const row of allHistograms) {
    const existing = histogramMap.get(row.session_id) ?? [];
    existing.push({ call_count: row.call_count, tool_name: row.tool_name });
    histogramMap.set(row.session_id, existing);
  }

  // HITL response latency: gap between each blocking Notification and the next
  // event in the session (LEAD), aggregated per session. One batch query.
  // run-kind-exempt: same batch of already-selected sessionIds as the
  // histogram query above — this is per-session scoring, not a people report.
  const gapRows = sessionIds.length
    ? await db.$queryRaw<
        { gap_ms: number; notification_kind: string | null; session_id: string }[]
      >(
        Prisma.sql`
          SELECT session_id::text AS session_id, notification_kind,
                 EXTRACT(EPOCH FROM (next_ts - ts)) * 1000 AS gap_ms
          FROM (
            SELECT session_id, ts, notification_kind,
                   LEAD(ts) OVER (PARTITION BY session_id ORDER BY ts) AS next_ts
            FROM events
            WHERE session_id = ANY(${sessionIds}::uuid[])
          ) q
          WHERE notification_kind IS NOT NULL AND next_ts IS NOT NULL
        `,
      )
    : [];
  const latencyMap = aggregateResponseLatency(
    gapRows.map((r) => ({
      gap_ms: Number(r.gap_ms),
      notification_kind: r.notification_kind,
      session_id: r.session_id,
    })),
  );

  let updated = 0;
  for (const s of sessions) {
    try {
      const durationSeconds = s.ended_at
        ? Math.round((s.ended_at.getTime() - s.started_at.getTime()) / 1000)
        : null;

      const frictionScore = computeFrictionScore({
        durationSeconds,
        interruptCount: s.interrupt_count,
        permissionDenyCount: s.permission_deny_count,
        status: s.status,
        toolCallCount: s.tool_call_count,
        toolErrorCount: s.tool_error_count,
        userMessageCount: s.user_message_count,
      });

      const histogram = (histogramMap.get(s.session_id) ?? []).map((r) => ({
        callCount: Number(r.call_count),
        toolName: r.tool_name,
      }));
      const shapeLabel = classifySessionShape(histogram, s.user_message_count, s.tool_call_count);

      const latency = latencyMap.get(s.session_id) ?? { sampleCount: 0, totalMs: 0 };

      // The `sessions` columns stay the denormalized "current value" every
      // dashboard, facet and SQL query already reads; the `scores` rows carry the
      // provenance (which scorer, at what version) that the columns cannot. Both
      // are written in one transaction so a scored session can never end up with
      // a column value and no matching score row, which would make the
      // calibration reads silently under-count.
      // run-kind-exempt: writes the friction_score/shape_label cache for the
      // one session `s` this loop iteration is scoring — a per-session scorer
      // write, not a people-facing aggregate.
      await db.$transaction([
        db.$executeRaw(Prisma.sql`
          UPDATE sessions
          SET friction_score        = ${frictionScore},
              shape_label           = ${shapeLabel},
              total_response_ms     = ${latency.totalMs},
              response_sample_count = ${latency.sampleCount}
          WHERE session_id = ${s.session_id}::uuid
        `),
        ...scoreUpserts([
          { scorerName: 'friction', subjectId: s.session_id, value: frictionScore },
          { label: shapeLabel, scorerName: 'session_shape', subjectId: s.session_id },
        ]).map((sql) => db.$executeRaw(sql)),
      ]);

      updated++;
    } catch (err) {
      logger?.warn({ err, sessionId: s.session_id }, 'Failed to update session effectiveness');
    }
  }
  return updated;
}

/**
 * Nightly job: computes friction_score and shape_label for sessions active in the last
 * 7 days that have settled and have no score since their last event.
 */
export async function runComputeEffectiveness(db: DbWithRaw, logger?: Logger): Promise<void> {
  const jobName = 'compute-effectiveness';
  const startedAt = new Date();

  const lockResult = await db.$queryRaw<[{ pg_try_advisory_lock: boolean }]>`
    SELECT pg_try_advisory_lock(hashtext(${`job:${jobName}`}))
  `;
  if (!lockResult[0]?.pg_try_advisory_lock) {
    logger?.warn({ jobName }, 'Advisory lock not acquired, skipping');
    return;
  }

  let jobRunId: bigint | undefined;
  try {
    const jobRun = await (db as Pick<PrismaClient, 'jobRun'>).jobRun.create({
      data: { jobName, startedAt, status: 'running' },
    });
    jobRunId = jobRun.id;

    let cursor = NIL_UUID;
    let total = 0;
    let updated = 0;
    for (;;) {
      // ACTIVE sessions wait: they end up COMPLETED or, after 24h of silence, ABANDONED,
      // and abandonment is part of the score. A COMPLETED one may still be resumed, so a
      // score older than the session's last event is stale and computed again. `scores`
      // rather than shape_label is the marker because it carries that timestamp.
      // run-kind-exempt: candidate selection for the per-session effectiveness
      // scorer — every session, interactive or not, must get a
      // friction_score/shape_label, since those are properties of the
      // session itself (see the class doc in lib/run-kind.ts).
      const sessions = await db.$queryRaw<SessionEffRow[]>(Prisma.sql`
        SELECT
          s.session_id, s.status, s.started_at, s.ended_at,
          s.tool_call_count, s.tool_error_count, s.permission_deny_count,
          s.interrupt_count, s.user_message_count
        FROM sessions s
        WHERE s.session_id > ${cursor}::uuid
          AND s.status <> 'ACTIVE'
          AND s.last_event_at >= NOW() - INTERVAL '7 days'
          AND NOT EXISTS (
            SELECT 1 FROM scores sc
            WHERE sc.subject_type = 'SESSION'
              AND sc.subject_id = s.session_id::text
              AND sc.scorer_name = 'session_shape'
              AND sc.scorer_version = ${SCORERS.session_shape.version}
              AND sc.created_at >= s.last_event_at
          )
        ORDER BY s.session_id
        LIMIT ${BACKFILL_BATCH_SIZE}
      `);
      const last = sessions[sessions.length - 1];
      if (!last) {
        break;
      }
      total += sessions.length;
      updated += await processEffectivenessBatch(db, sessions, logger);
      cursor = last.session_id;
    }

    await (db as Pick<PrismaClient, 'jobRun'>).jobRun.update({
      data: { finishedAt: new Date(), status: 'success' },
      where: { id: jobRunId },
    });

    logger?.info({ jobName, total, updated }, 'Effectiveness computation complete');
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    logger?.error({ err, jobName }, 'Effectiveness computation failed');
    if (jobRunId !== undefined) {
      await (db as Pick<PrismaClient, 'jobRun'>).jobRun
        .update({
          data: { errorText, finishedAt: new Date(), status: 'error' },
          where: { id: jobRunId },
        })
        .catch(() => {});
    }
  } finally {
    await db.$queryRaw`SELECT pg_advisory_unlock(hashtext(${`job:${jobName}`}))`.catch(() => {});
  }
}

/**
 * Re-score: the path that makes a scorer change cheap (P13-001).
 *
 * The nightly job only looks back 7 days, and the historical backfill selects on
 * `shape_label IS NULL`, which is the right idempotency marker for "never scored" but
 * makes *re*-scoring impossible — a once-scored session never re-enters its candidate
 * set, so every scorer change previously needed its own one-shot backfill job
 * (the pattern already spent on `backfill-redaction` and
 * `compute-effectiveness-backfill`).
 *
 * This selects on the absence of a `scores` row at the **current** scorer version
 * instead. Bump `FRICTION_VERSION` or `SESSION_SHAPE_VERSION`, trigger this once,
 * and every session is re-scored — with the prior version's rows left intact so a
 * trend can show the boundary rather than silently blending two scorers.
 *
 * Idempotent: a session that already has rows at the current version drops out of
 * the candidate set, so a re-run over an up-to-date dataset processes nothing.
 * Operator-triggered; no cadence.
 */
export async function runRescoreEffectiveness(
  db: DbWithRaw,
  logger?: Logger,
  batchSize: number = BACKFILL_BATCH_SIZE,
): Promise<void> {
  const jobName = 'rescore-effectiveness';
  await withJobRun(db, jobName, logger, async () => {
    let cursor = NIL_UUID;
    let totalUpdated = 0;
    let batches = 0;
    for (;;) {
      // A session is a candidate when it has no `session_shape` row at the
      // current version. Shape is the marker rather than friction for the same
      // reason the other two jobs use `shape_label`: classifySessionShape is
      // total, whereas computeFrictionScore legitimately returns null.
      // run-kind-exempt: re-score-at-current-version walk for the per-session
      // effectiveness scorer — bumping the scorer version must re-score every
      // session, CI/eval included, exactly like the nightly/backfill paths do.
      const sessions = await db.$queryRaw<SessionEffRow[]>(Prisma.sql`
      SELECT
        s.session_id, s.status, s.started_at, s.ended_at,
        s.tool_call_count, s.tool_error_count, s.permission_deny_count,
        s.interrupt_count, s.user_message_count
      FROM sessions s
      WHERE s.session_id > ${cursor}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM scores sc
          WHERE sc.subject_type = 'SESSION'
            AND sc.subject_id = s.session_id::text
            AND sc.scorer_name = 'session_shape'
            AND sc.scorer_version = ${SCORERS.session_shape.version}
        )
      ORDER BY s.session_id
      LIMIT ${batchSize}
    `);
      if (sessions.length === 0) {
        break;
      }

      totalUpdated += await processEffectivenessBatch(db, sessions, logger);
      batches++;

      const last = sessions[sessions.length - 1];
      if (!last) {
        break;
      }
      cursor = last.session_id;
    }

    logger?.info({ batches, jobName, updated: totalUpdated }, 'Effectiveness re-score complete');
  });
}

/**
 * One-shot backfill: scores ALL historical sessions that have never been scored
 * (`shape_label IS NULL`), with no recency window — the bridge for sessions older
 * than the nightly job's 7-day reach (DESIGN_DOC §10.3 "captured now, surfaced
 * later"). Batched via a `session_id` cursor so it (a) never issues an unbounded
 * UPDATE that locks the table and (b) advances past any row that fails to update
 * rather than re-fetching it forever within a single run. Idempotent: scored
 * sessions drop out of the `shape_label IS NULL` filter, so a re-run over an
 * already-backfilled dataset processes nothing.
 *
 * Intended for operator-initiated one-shot invocation (via `triggerJob` from a
 * script), not the scheduler — it has no configured cadence.
 */
export async function runComputeEffectivenessBackfill(
  db: DbWithRaw,
  logger?: Logger,
  batchSize: number = BACKFILL_BATCH_SIZE,
): Promise<void> {
  const jobName = 'compute-effectiveness-backfill';
  const startedAt = new Date();

  const lockResult = await db.$queryRaw<[{ pg_try_advisory_lock: boolean }]>`
    SELECT pg_try_advisory_lock(hashtext(${`job:${jobName}`}))
  `;
  if (!lockResult[0]?.pg_try_advisory_lock) {
    logger?.warn({ jobName }, 'Advisory lock not acquired, skipping');
    return;
  }

  let jobRunId: bigint | undefined;
  try {
    const jobRun = await (db as Pick<PrismaClient, 'jobRun'>).jobRun.create({
      data: { jobName, startedAt, status: 'running' },
    });
    jobRunId = jobRun.id;

    let cursor = NIL_UUID;
    let totalUpdated = 0;
    let batches = 0;
    for (;;) {
      // run-kind-exempt: historical backfill walk for the per-session
      // effectiveness scorer — same reasoning as the nightly job's candidate
      // query above, just with no recency window.
      const sessions = await db.$queryRaw<SessionEffRow[]>(Prisma.sql`
        SELECT
          session_id, status, started_at, ended_at,
          tool_call_count, tool_error_count, permission_deny_count,
          interrupt_count, user_message_count
        FROM sessions
        WHERE shape_label IS NULL
          AND session_id > ${cursor}::uuid
        ORDER BY session_id
        LIMIT ${batchSize}
      `);
      if (sessions.length === 0) {
        break;
      }

      totalUpdated += await processEffectivenessBatch(db, sessions, logger);
      batches++;

      const last = sessions[sessions.length - 1];
      if (!last) {
        break;
      }
      cursor = last.session_id;
    }

    await (db as Pick<PrismaClient, 'jobRun'>).jobRun.update({
      data: { finishedAt: new Date(), status: 'success' },
      where: { id: jobRunId },
    });

    logger?.info({ batches, jobName, updated: totalUpdated }, 'Effectiveness backfill complete');
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    logger?.error({ err, jobName }, 'Effectiveness backfill failed');
    if (jobRunId !== undefined) {
      await (db as Pick<PrismaClient, 'jobRun'>).jobRun
        .update({
          data: { errorText, finishedAt: new Date(), status: 'error' },
          where: { id: jobRunId },
        })
        .catch(() => {});
    }
  } finally {
    await db.$queryRaw`SELECT pg_advisory_unlock(hashtext(${`job:${jobName}`}))`.catch(() => {});
  }
}
