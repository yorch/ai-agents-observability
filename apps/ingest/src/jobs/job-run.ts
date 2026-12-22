import type { PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';

export type JobRunDb = Pick<PrismaClient, 'jobRun'> & {
  $queryRaw: PrismaClient['$queryRaw'];
  $transaction: PrismaClient['$transaction'];
};

/**
 * What a scorer job needs: the scaffold's own surface plus the raw write path
 * its batched upserts go through. Three jobs had this same five-line
 * intersection pasted verbatim, which is three places for it to drift and no
 * signal when one of them does. A job needing more (an `auditLog`, say)
 * intersects on top of this rather than restating it.
 */
export type JobRawDb = JobRunDb & {
  $executeRaw: PrismaClient['$executeRaw'];
};

/** Longer than any job runs. Prisma ends an interactive transaction after 5 s by default. */
const LOCK_TIMEOUT_MS = 24 * 3_600_000;
/** How long to wait for a free pool connection to hold the lock on. */
const LOCK_MAX_WAIT_MS = 30_000;

/**
 * Standard job scaffold: pg advisory lock (skip if another run holds it), a JobRun row for
 * observability, success/error status updates. Every job runs through this.
 *
 * The lock is transaction-scoped and held by one otherwise idle transaction for as long as the
 * job runs. A session-level lock cannot work through a pool: the unlock may reach another
 * connection, which leaves the lock held and every later run skipped, and a second run on the
 * same connection is granted the lock again. `fn` must keep using the normal client, not this
 * transaction: a job commits as it goes. Each running job therefore occupies one extra pool
 * connection (index.ts sizes the pool for it).
 */
export async function withJobRun(
  db: JobRunDb,
  jobName: string,
  logger: Logger | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  let acquired = false;
  try {
    await db.$transaction(
      async (tx) => {
        const rows = await tx.$queryRaw<{ locked: boolean }[]>`
          SELECT pg_try_advisory_xact_lock(hashtext(${`job:${jobName}`})) AS locked
        `;
        if (!rows[0]?.locked) {
          logger?.warn({ jobName }, 'Advisory lock not acquired, skipping job run');
          return;
        }
        acquired = true;
        await recordRun(db, jobName, logger, fn);
      },
      { maxWait: LOCK_MAX_WAIT_MS, timeout: LOCK_TIMEOUT_MS },
    );
  } catch (err) {
    if (!acquired) {
      throw err;
    }
    // The job itself has finished and recorded its outcome; only its lock connection was lost.
    logger?.error({ err, jobName }, 'Job lock connection was lost during the run');
  }
}

async function recordRun(
  db: JobRunDb,
  jobName: string,
  logger: Logger | undefined,
  fn: () => Promise<void>,
): Promise<void> {
  let jobRunId: bigint | undefined;
  try {
    const jobRun = await db.jobRun.create({
      data: { jobName, startedAt: new Date(), status: 'running' },
    });
    jobRunId = jobRun.id;

    await fn();

    await db.jobRun.update({
      data: { finishedAt: new Date(), status: 'success' },
      where: { id: jobRunId },
    });
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    logger?.error({ err, jobName }, 'Job failed');
    if (jobRunId !== undefined) {
      await db.jobRun
        .update({
          data: { errorText, finishedAt: new Date(), status: 'error' },
          where: { id: jobRunId },
        })
        .catch(() => {});
    }
  }
}
