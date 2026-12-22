import type { PrismaClient } from '@ai-agents-observability/db';
import { Prisma } from '@ai-agents-observability/db';
import type { S3Client } from '@aws-sdk/client-s3';
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  ListObjectsV2Command,
} from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import { purgeJudgeRationales } from '../lib/judge-rationales';
import { withJobRun } from './job-run';

export { effectiveRetentionDays } from './retention-policy';

/** How long an object may exist before no session pointing at it means that it is an orphan. */
const ORPHAN_GRACE_MS = 3_600_000;

/**
 * Enforces configurable transcript retention, honoring per-team overrides.
 * Deletes S3 objects whose session's transcript is older than the session
 * owner's team's effective retention, then clears the transcript pointer and the
 * indexed text in Postgres. Also sweeps orphaned S3 keys. Skips if the global default is 0
 * (retention disabled org-wide).
 */
export async function runSweepRetention(
  db: PrismaClient,
  s3: S3Client,
  bucket: string,
  retentionDays: number,
  orgMaxRetentionDays: number,
  logger?: Logger,
): Promise<void> {
  // Note: we do NOT early-return when the global default is 0. A global of 0
  // disables retention only for sessions with no per-team override; a team that
  // sets its own retention_days must still be swept (P9-004). The per-row SQL
  // below treats 0 (global or team) as "disabled" via NULLIF and skips those rows.

  const jobName = 'sweep-retention';
  await withJobRun(db, jobName, logger, async () => {
    // Find sessions whose transcript is older than the OWNER's team effective
    // retention. Effective days = team override (if set & non-zero) else the
    // global default; clamped to the org max. `NULLIF(x, 0)` makes 0 mean
    // "disabled" at BOTH levels: a team retention_days of 0 falls back to the
    // global default (it must NEVER mean "delete everything"), and when the
    // resolved value is NULL (global 0 with no override) the row is excluded —
    // retention is disabled for that session. Note LEAST() ignores NULLs, so the
    // `IS NOT NULL` guard is required to keep disabled rows from clamping to the
    // org max. Computed per-row so one query covers every team's policy.
    // run-kind-exempt: retention sweep. This deletes stored transcript bytes
    // once they age past the policy window — a storage-lifecycle operation on
    // the row, not a report about a person. A CI or eval session's transcript
    // occupies S3 exactly like an interactive one's and must age out the same
    // way, or non-interactive transcripts would accumulate forever.
    const expiredRows = await db.$queryRaw<{ session_id: string; transcript_s3_key: string }[]>(
      Prisma.sql`
        SELECT s.session_id::text AS session_id, s.transcript_s3_key
        FROM sessions s
        JOIN users u ON u.id = s.user_id
        LEFT JOIN teams t ON t.id = u.primary_team_id
        WHERE s.transcript_s3_key IS NOT NULL
          AND COALESCE(NULLIF(t.retention_days, 0), NULLIF(${retentionDays}::int, 0)) IS NOT NULL
          AND s.transcript_uploaded_at <
            NOW() - (LEAST(
                       COALESCE(NULLIF(t.retention_days, 0), NULLIF(${retentionDays}::int, 0)),
                       ${orgMaxRetentionDays}::int
                     ) * INTERVAL '1 day')
      `,
    );
    const expired = expiredRows.map((r) => ({
      sessionId: r.session_id,
      transcriptS3Key: r.transcript_s3_key,
    }));

    let purged = 0;
    const purgedSessionIds: string[] = [];
    for (const session of expired) {
      if (!session.transcriptS3Key) {
        continue;
      }
      try {
        await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: session.transcriptS3Key }));
        await db.session.update({
          data: {
            transcriptBytes: null,
            transcriptS3Key: null,
            transcriptUploadedAt: null,
          },
          where: { sessionId: session.sessionId },
        });
        purged++;
        purgedSessionIds.push(session.sessionId);
      } catch (err) {
        logger?.warn({ err, sessionId: session.sessionId }, 'Failed to purge transcript');
      }
    }

    // Text copied out of a transcript must not outlive it. This covers the sessions purged above
    // and any whose transcript was removed earlier without its copies.
    const derivedRows = await purgeDerivedText(db);

    // P13-009: a judge rationale is derived from the transcript and inherits its
    // retention. Leaving it behind would keep a model's account of a
    // conversation past the point where the conversation itself was deleted.
    // The score rows survive (the label is still true of a session that exists);
    // only the now-dangling pointer is cleared.
    const rationalesPurged = await purgeJudgeRationales(
      db,
      s3,
      bucket,
      purgedSessionIds,
      { clearRefs: true },
      logger,
    );

    // Sweep orphaned S3 keys: list objects under transcripts/ and check for
    // sessions that no longer exist
    let orphans = 0;
    const orphanBefore = Date.now() - ORPHAN_GRACE_MS;
    let continuationToken: string | undefined;
    const knownKeys = new Set(expired.map((s) => s.transcriptS3Key).filter(Boolean));

    do {
      const list = await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          ContinuationToken: continuationToken,
          MaxKeys: 500,
          Prefix: 'transcripts/',
        }),
      );

      // An upload writes its object before it records the key on the session, so a very new
      // object looks like an orphan.
      const keys = (list.Contents ?? [])
        .filter((o) => !o.LastModified || o.LastModified.getTime() < orphanBefore)
        .map((o) => o.Key)
        .filter(Boolean) as string[];

      // Batch-check which keys have a matching session
      if (keys.length > 0) {
        const rows = await db.session.findMany({
          select: { transcriptS3Key: true },
          where: { transcriptS3Key: { in: keys } },
        });
        const trackedKeys = new Set(rows.map((r) => r.transcriptS3Key));

        const orphanKeys = keys.filter((key) => !trackedKeys.has(key) && !knownKeys.has(key));
        if (orphanKeys.length > 0) {
          await s3
            .send(
              new DeleteObjectsCommand({
                Bucket: bucket,
                Delete: { Objects: orphanKeys.map((Key) => ({ Key })) },
              }),
            )
            .then((res) => {
              orphans += res.Deleted?.length ?? 0;
              for (const err of res.Errors ?? []) {
                logger?.warn({ key: err.Key, message: err.Message }, 'Failed to delete orphan');
              }
            })
            .catch((err) => logger?.warn({ err }, 'Failed to batch-delete orphans'));
        }
      }

      continuationToken = list.NextContinuationToken;
    } while (continuationToken);

    logger?.info(
      {
        derivedRows,
        jobName,
        orphans,
        purged,
        rationalesPurged,
        retentionDays,
        total: expired.length,
      },
      'Retention sweep complete',
    );
  });
}

/** Deletes search-index and embedding rows of sessions that no longer have a transcript. */
async function purgeDerivedText(db: PrismaClient): Promise<number> {
  // run-kind-exempt: storage lifecycle, like the sweep above.
  const orphaned = (table: Prisma.Sql) => Prisma.sql`
    DELETE FROM ${table} d
    USING sessions s
    WHERE s.session_id = d.session_id AND s.transcript_s3_key IS NULL
  `;
  let deleted = await db.$executeRaw(orphaned(Prisma.sql`transcript_index`));
  // Exists only where the semantic search prototype was set up.
  const [embeddings] = await db.$queryRaw<{ present: boolean }[]>`
    SELECT to_regclass('transcript_embeddings') IS NOT NULL AS present
  `;
  if (embeddings?.present) {
    deleted += await db.$executeRaw(orphaned(Prisma.sql`transcript_embeddings`));
  }
  return deleted;
}
