import { Prisma } from '@ai-agents-observability/db';
import { conversationText } from '@ai-agents-observability/queries/transcript-parser';
import { createNumbering } from '@ai-agents-observability/queries/transcript-turns';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import { readTranscript } from '../lib/read-transcript';
import { itemOutcome, type JobRunDb, withJobRun } from './job-run';

type SessionRow = { session_id: string; transcript_s3_key: string; uploaded_at: string | null };

type IndexRow = { idx: number; role: string; text: string; ts: string };

/** Sessions selected at a time. The job keeps going until none is left. */
const PAGE = 200;
const ROWS_PER_INSERT = 200;
const MAX_TEXT_CHARS = 100_000;
const WRITE_TIMEOUT_MS = 5 * 60_000;
const NIL_UUID = '00000000-0000-0000-0000-000000000000';

/**
 * Indexes what people wrote and agents answered into `transcript_index`, the full-text table
 * behind transcript search. `message_idx` is the turn number the transcript viewers use.
 *
 * A session is indexed when it has no rows yet, or when its transcript was uploaded again after
 * `indexed_at` (which holds the upload time of the object that was read, not the time of the
 * run, so an upload during a run is not missed).
 */
export async function runIndexTranscripts(
  db: JobRunDb,
  s3: S3Client,
  bucket: string,
  logger?: Logger,
): Promise<void> {
  const jobName = 'index-transcripts';
  await withJobRun(db, jobName, logger, async () => {
    let cursor = NIL_UUID;
    let indexed = 0;
    let failed = 0;
    let total = 0;
    for (;;) {
      // run-kind-exempt: transcript indexing. FTS indexing operates on whatever
      // transcript was stored, regardless of run kind — a CI session's transcript
      // is real stored content and must be searchable/findable by the same
      // mechanism as an interactive one's, or index-transcripts would leave a
      // permanent gap for every non-interactive session.
      const sessions = await db.$queryRaw<SessionRow[]>`
        SELECT s.session_id::text AS session_id, s.transcript_s3_key,
               s.transcript_uploaded_at::text AS uploaded_at
        FROM sessions s
        WHERE s.transcript_s3_key IS NOT NULL
          AND s.session_id > ${cursor}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM transcript_index ti
            WHERE ti.session_id = s.session_id
              AND ti.indexed_at >= COALESCE(s.transcript_uploaded_at, '-infinity')
          )
        ORDER BY s.session_id
        LIMIT ${PAGE}
      `;
      for (const session of sessions) {
        cursor = session.session_id;
        total++;
        try {
          const lines = await readTranscript(s3, bucket, session.transcript_s3_key, logger);
          if (lines === null) {
            failed++;
            continue;
          }
          const rows: IndexRow[] = [];
          const number = createNumbering();
          for (const line of lines) {
            const idx = number(line);
            const said = conversationText(line);
            if (idx !== null && said) {
              rows.push({
                idx,
                role: said.role,
                // Postgres text cannot hold NUL.
                text: said.text.slice(0, MAX_TEXT_CHARS).replaceAll('\u0000', ''),
                ts: ('timestamp' in line && line.timestamp) || '',
              });
            }
          }
          if (await writeIndex(db, session, rows)) {
            indexed++;
          }
        } catch (err) {
          failed++;
          logger?.warn({ err, sessionId: session.session_id }, 'Failed to index transcript');
        }
      }
      if (sessions.length < PAGE) {
        break;
      }
    }
    logger?.info({ failed, indexed, jobName, total }, 'Transcript indexing complete');
    return itemOutcome(failed, total, 'transcripts');
  });
}

/** Replaces a session's rows. False when its transcript was removed while it was being read. */
async function writeIndex(db: JobRunDb, session: SessionRow, rows: IndexRow[]): Promise<boolean> {
  // A transcript with nothing to index still gets one row, so it is not read again every run.
  const all = rows.length > 0 ? rows : [{ idx: -1, role: '__empty__', text: ' ', ts: '' }];
  return db.$transaction(
    async (tx) => {
      // The row lock keeps a retention sweep or an erasure from removing the transcript between
      // this check and the insert, which would leave its text behind.
      // run-kind-exempt: one session, already selected above.
      const live = await tx.$queryRaw<unknown[]>`
        SELECT 1 FROM sessions
        WHERE session_id = ${session.session_id}::uuid
          AND transcript_s3_key = ${session.transcript_s3_key}
        FOR SHARE
      `;
      if (live.length === 0) {
        return false;
      }
      await tx.$executeRaw`
        DELETE FROM transcript_index WHERE session_id = ${session.session_id}::uuid
      `;
      for (let i = 0; i < all.length; i += ROWS_PER_INSERT) {
        const part = all.slice(i, i + ROWS_PER_INSERT);
        await tx.$executeRaw(Prisma.sql`
          INSERT INTO transcript_index (session_id, message_idx, role, ts, content_text, indexed_at)
          SELECT ${session.session_id}::uuid, r.idx, r.role, NULLIF(r.ts, '')::timestamptz, r.body,
                 COALESCE(${session.uploaded_at}::timestamptz, now())
          FROM unnest(
            ${part.map((r) => r.idx)}::int[],
            ${part.map((r) => r.role)}::text[],
            ${part.map((r) => r.ts)}::text[],
            ${part.map((r) => r.text)}::text[]
          ) AS r(idx, role, ts, body)
        `);
      }
      return true;
    },
    { maxWait: 30_000, timeout: WRITE_TIMEOUT_MS },
  );
}
