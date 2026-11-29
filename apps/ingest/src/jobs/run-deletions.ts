import type { PrismaClient } from '@ai-agents-observability/db';
import { DeleteObjectsCommand, type S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import { purgeJudgeRationales } from '../lib/judge-rationales';

/**
 * The database half of an erasure, in ONE transaction (docs/mcp/REVIEW-db.md m7).
 *
 * The user row is locked `FOR NO KEY UPDATE` first, the same lock `assertLiveInTx`
 * (apps/mcp) takes: an MCP write in flight either commits before this transaction (and
 * its audit rows are then deleted below) or waits and is refused once the user is gone,
 * so no audit row (and no `audit_log_context` row naming the client / token) can land
 * between the audit delete and the user delete. The account is also deactivated and
 * every consent and token revoked up front, mirroring `revokeAllForUser`
 * (packages/oauth/src/revocation.ts; apps/ingest does not depend on that package, and
 * the rows below it would cascade away anyway). Then:
 *  - audit rows where the user is the actor are deleted (actor FK is RESTRICT);
 *    `audit_log_context` rows go with them (ON DELETE CASCADE);
 *  - the user is deleted, which cascades sessions, events, PR links and every OAuth row
 *    (tokens, codes, authorization requests, consents, confirmations). Audit rows where
 *    the user is only the TARGET keep their actor's context (the actor's client and
 *    token, not this user's) and have `target_user_id` set NULL.
 */
export async function eraseUserRows(db: PrismaClient, userId: string): Promise<void> {
  await db.$transaction(
    async (tx) => {
      await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
      const now = new Date();
      await tx.user.update({ data: { deactivatedAt: now }, where: { id: userId } });
      await tx.oAuthConsent.updateMany({
        data: { revokedAt: now },
        where: { revokedAt: null, userId },
      });
      await tx.oAuthToken.updateMany({
        data: { revokedAt: now, revokedReason: 'user_deleted' },
        where: { revokedAt: null, userId },
      });
      await tx.auditLog.deleteMany({ where: { actorUserId: userId } });
      await tx.user.delete({ where: { id: userId } });
    },
    { maxWait: 10_000, timeout: 600_000 },
  );
}

/**
 * Processes pending DeletionRequest rows.
 * For each request:
 *  1. Deletes S3 transcript objects (best-effort; errors are logged and skipped).
 *  2. eraseUserRows: one transaction that revokes OAuth access, deletes audit_log
 *     rows where the user is the actor (FK RESTRICT; their audit_log_context rows
 *     cascade) and deletes the user row (cascades sessions, events, PR links and all
 *     OAuth rows; audit rows where the user is the target are SET NULL).
 *     The DeletionRequest row itself is removed by cascade when the user is deleted.
 * Uses pg advisory lock to prevent concurrent runs.
 */
export async function runDeletions(
  db: PrismaClient,
  s3: S3Client,
  bucket: string,
  logger?: Logger,
): Promise<void> {
  const jobName = 'run-deletions';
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
    const jobRun = await db.jobRun.create({
      data: { jobName, startedAt, status: 'running' },
    });
    jobRunId = jobRun.id;

    const pending = await db.deletionRequest.findMany({
      include: {
        user: {
          select: {
            githubLogin: true,
            sessions: { select: { sessionId: true, transcriptS3Key: true } },
          },
        },
      },
      where: { processedAt: null },
    });

    let deleted = 0;
    for (const req of pending) {
      try {
        // Batch-delete all transcripts for this user (up to 1000 per S3 request).
        const transcriptKeys = req.user.sessions
          .map((s) => s.transcriptS3Key)
          .filter((k): k is string => k !== null);
        const CHUNK_SIZE = 1000;
        for (let i = 0; i < transcriptKeys.length; i += CHUNK_SIZE) {
          const chunk = transcriptKeys.slice(i, i + CHUNK_SIZE);
          await s3
            .send(
              new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: chunk.map((Key) => ({ Key })) },
              }),
            )
            .catch((err) => {
              logger?.warn({ count: chunk.length, err }, 'S3 batch delete failed (continuing)');
            });
        }

        // Scores are keyed by a heterogeneous subject_id (session uuid, skill
        // name, mcp server name), so there is no FK to cascade from — session
        // scores must be deleted explicitly or a GDPR deletion would leave
        // per-session rows behind. Chunked for the same reason as the S3 deletes.
        const sessionIds = req.user.sessions.map((s) => s.sessionId);

        // P13-009: judge rationales are derived from those transcripts and live
        // in S3 under their own prefix, so nothing above has removed them. They
        // must go before the score rows that point at them — once the rows are
        // gone, the keys are unrecoverable and the objects leak forever.
        // `clearRefs: false`: the rows are deleted on the next line.
        await purgeJudgeRationales(db, s3, bucket, sessionIds, { clearRefs: false }, logger);
        for (let i = 0; i < sessionIds.length; i += CHUNK_SIZE) {
          await db.score.deleteMany({
            where: {
              subjectId: { in: sessionIds.slice(i, i + CHUNK_SIZE) },
              subjectType: 'SESSION',
            },
          });
        }

        await eraseUserRows(db, req.userId);
        deleted++;
        logger?.info(
          { login: req.user.githubLogin, requestId: req.id },
          'Deletion request processed',
        );
      } catch (err) {
        logger?.error({ err, requestId: req.id }, 'Failed to process deletion request');
      }
    }

    await db.jobRun.update({
      data: { finishedAt: new Date(), status: 'success' },
      where: { id: jobRunId },
    });

    logger?.info({ deleted, jobName, total: pending.length }, 'Deletion job complete');
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    logger?.error({ err, jobName }, 'Deletion job failed');
    if (jobRunId !== undefined) {
      await db.jobRun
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
