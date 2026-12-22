import { Prisma } from '@ai-agents-observability/db';
import type { Logger } from 'pino';

import { listEventChunks } from '../lib/hypertable-chunks';
import { type JobRawDb, withJobRun } from './job-run';

/**
 * Moves `sessions.ended_at` to the session's last `Stop` or `SessionEnd`.
 *
 * Ingest used to keep the first Stop, which fires after every response, so history says
 * most sessions lasted one turn. New events are aggregated correctly; this repairs the
 * rest. It is an operator-triggered job and not a SQL migration because it has to read the
 * whole events hypertable, and migrations block every service from starting.
 *
 * One chunk at a time, so no statement is long. It only ever moves an end later, so it is
 * safe while ingest is writing, and repeating it changes nothing. `status` is left alone:
 * whether an old session was resumed and then dropped is not worth restating history for.
 */
export async function runBackfillSessionEnds(db: JobRawDb, logger?: Logger): Promise<void> {
  const jobName = 'backfill-session-ends';
  await withJobRun(db, jobName, logger, async () => {
    const chunks = await listEventChunks(db);
    let updated = 0;
    for (const { rangeEnd, rangeStart } of chunks) {
      // run-kind-exempt: repairs a stored column on the session row; a CI or eval
      // session's end was recorded wrongly in the same way.
      updated += await db.$executeRaw(Prisma.sql`
        UPDATE sessions s
        SET ended_at = e.ended_at
        FROM (
          SELECT session_id, user_id, MAX(ts) AS ended_at
          FROM events
          WHERE ts >= ${rangeStart} AND ts < ${rangeEnd}
            AND event_type IN ('Stop', 'SessionEnd')
          GROUP BY session_id, user_id
        ) e
        WHERE s.session_id = e.session_id
          AND s.user_id = e.user_id
          AND e.ended_at > s.ended_at
      `);
    }
    logger?.info({ chunks: chunks.length, jobName, updated }, 'Session end backfill complete');
    return { summary: updated === 0 ? 'Nothing to correct.' : `End times corrected: ${updated}.` };
  });
}
