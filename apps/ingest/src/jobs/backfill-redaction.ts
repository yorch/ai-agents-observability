import type { PrismaClient } from '@ai-agents-observability/db';
import { Prisma } from '@ai-agents-observability/db';
import { scanRedactionMarkers } from '@ai-agents-observability/redaction';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import { readTranscriptLines } from '../lib/read-transcript';
import { itemOutcome, type JobRunDb, withJobRun } from './job-run';

// jobRun + $queryRaw come from JobRunDb (the shared job scaffold); this job also
// reads `session` rows and issues a parameterized UPDATE.
export type DbWithRaw = JobRunDb &
  Pick<PrismaClient, 'session'> & {
    $executeRaw: PrismaClient['$executeRaw'];
  };

// Page size for the keyset walk below. Caps how many candidate rows are held in
// memory (and how many transcripts are downloaded) at once; the job pages
// through the whole eligible set in one invocation.
const PAGE = 500;

// Independent, read-only S3 GETs within a page run concurrently up to this many
// in flight — cuts the wall-clock of a large backlog without hammering S3.
const DOWNLOAD_CONCURRENCY = 8;

type BackfillRow = {
  redaction_flags: string[];
  session_id: string;
  started_at: Date;
  transcript_s3_key: string;
  /** As text, because a Date drops the microseconds. */
  uploaded_at: string | null;
};

/**
 * Operator-triggered one-shot: corrects `sessions.redaction_flags` for sessions
 * whose transcript was archived before that column existed, or while ingest
 * recorded only its own pass and missed what the client had already redacted.
 * Redaction always ran — only the per-session flag summary is
 * wrong — so this scans the stored (already-redacted) transcript text for
 * `[REDACTED:<class>]` markers left behind by the pipeline (via the shared
 * scanRedactionMarkers from packages/redaction), rather than re-running
 * redaction against it. The flags become exactly what an upload of that text would
 * record today, so a class the scan no longer counts (a model signature taken for a
 * secret) goes away too. A transcript uploaded again meanwhile keeps the upload's flags.
 *
 * Drains the whole eligible backlog in a single invocation via a keyset walk
 * over `(started_at, session_id)`. Every stored transcript is a candidate, also
 * one with flags, because those can be wrong. Advancing the cursor past every row we look at — flagged or not — guarantees
 * forward progress and termination while capping memory at `PAGE` rows.
 */
export async function runBackfillRedaction(
  db: DbWithRaw,
  s3: S3Client,
  bucket: string,
  logger?: Logger,
): Promise<void> {
  const jobName = 'backfill-redaction';

  await withJobRun(db, jobName, logger, async () => {
    let candidates = 0;
    let scanned = 0;
    let flagged = 0;
    let skipped = 0;
    let failed = 0;

    // Download + scan + (conditionally) flag one session. Counters are mutated
    // via closure; safe under concurrency since JS runs these to completion
    // without preemption between increments.
    const processRow = async (row: BackfillRow): Promise<void> => {
      try {
        const lines = await readTranscriptLines(s3, bucket, row.transcript_s3_key, logger);
        if (lines === null) {
          skipped++;
          return;
        }

        // Whole raw lines, as in processTranscript: markers sit in tool inputs and results too.
        const found = new Set<string>();
        for (const line of lines) {
          for (const flag of scanRedactionMarkers(line)) {
            found.add(flag);
          }
        }
        scanned++;

        const flags = [...found].sort();
        if (flags.join() !== [...row.redaction_flags].sort().join()) {
          // run-kind-exempt: redaction backfill. It writes the marker-scan
          // result for a row already identified by session_id (from the
          // candidate walk below) — every transcript was redacted at ingest
          // regardless of run kind, so the flag summary must cover CI and eval
          // sessions too or their (already-redacted) transcripts would carry a
          // permanently-wrong "nothing was redacted" summary.
          await db.$executeRaw(Prisma.sql`
            UPDATE sessions
            SET redaction_flags = ${flags}::text[]
            WHERE session_id = ${row.session_id}::uuid
              AND transcript_uploaded_at::text IS NOT DISTINCT FROM ${row.uploaded_at}
          `);
          flagged++;
        }
      } catch (err) {
        failed++;
        logger?.warn({ err, sessionId: row.session_id }, 'Failed to backfill redaction flags');
      }
    };

    // Keyset cursor over (started_at, session_id) — a tuple so sessions sharing
    // an exact started_at can't be skipped at a page boundary.
    let cursor: { id: string; ts: Date } | null = null;

    for (;;) {
      // run-kind-exempt: candidate walk for the backfill above — every session
      // with an already-stored (already-redacted) transcript is a candidate,
      // independent of run kind, since redaction
      // itself was never run-kind-gated.
      const rows = await db.$queryRaw<BackfillRow[]>(Prisma.sql`
        SELECT s.session_id, s.started_at, s.transcript_s3_key, s.redaction_flags,
               s.transcript_uploaded_at::text AS uploaded_at
        FROM sessions s
        WHERE s.transcript_s3_key IS NOT NULL
          ${
            cursor
              ? Prisma.sql`AND (s.started_at, s.session_id) < (${cursor.ts}, ${cursor.id}::uuid)`
              : Prisma.empty
          }
        ORDER BY s.started_at DESC, s.session_id DESC
        LIMIT ${PAGE}
      `);

      if (rows.length === 0) {
        break;
      }
      candidates += rows.length;
      const last = rows[rows.length - 1] as BackfillRow;
      cursor = { id: last.session_id, ts: last.started_at };

      for (let i = 0; i < rows.length; i += DOWNLOAD_CONCURRENCY) {
        await Promise.all(rows.slice(i, i + DOWNLOAD_CONCURRENCY).map(processRow));
      }

      if (rows.length < PAGE) {
        break;
      }
    }

    // Every candidate errored → a systemic failure (S3 unreachable / bad creds),
    // not a clean drain. Surface it as a failed run rather than a green one
    // (parity with sync-jira), but only when we actually attempted work.
    if (candidates > 0 && failed === candidates) {
      throw new Error(`backfill-redaction: all ${failed} transcript scans failed`);
    }

    logger?.info(
      { candidates, failed, flagged, jobName, scanned, skipped },
      'Redaction-flag backfill complete',
    );
    const missing =
      skipped > 0 ? ` ${skipped} could not be read (missing or damaged) and stay as they are.` : '';
    return (
      itemOutcome(failed, candidates, 'transcript scans') ?? {
        summary: `Read ${scanned} transcripts, corrected ${flagged}.${missing}`,
      }
    );
  });
}
