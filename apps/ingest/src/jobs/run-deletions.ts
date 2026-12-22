import {
  lockActiveAdmins,
  type Tx,
  withTxRetry,
  wouldOrphanAdmins,
} from '@ai-agents-observability/actions';
import type { PrismaClient } from '@ai-agents-observability/db';
import { revokeAllForUser } from '@ai-agents-observability/oauth';
import type { S3Client } from '@aws-sdk/client-s3';
import type { Logger } from 'pino';

import {
  clearPendingErasure,
  listPendingErasures,
  savePendingErasure,
} from '../lib/pending-erasure';
import { deleteObjects, type S3Deps, type SseRequest } from '../lib/s3';
import { withJobRun } from './job-run';
import { refreshCaggs } from './refresh-caggs';

/** The request stays queued; the next run erases the user once another admin exists. */
export class LastAdminErasureError extends Error {
  override readonly name = 'LastAdminErasureError';

  constructor() {
    super(
      'on hold: this user is the last active org admin. Promote another admin and the next run will erase them',
    );
  }
}

/**
 * The database half of an erasure, in ONE transaction (docs/mcp/REVIEW-db.md m7).
 *
 * The user row is locked `FOR UPDATE` before anything is deleted. An MCP write in flight
 * (`assertLiveInTx` in apps/mcp locks the same row) either commits first, and its audit
 * rows are then deleted below, or waits and is refused once the user is gone. The lock
 * also blocks the foreign-key check of a new session row, so ingest cannot add one
 * behind the session delete.
 *
 * Deleting the user cascades to its tokens, OAuth rows, memberships, policy and deletion
 * requests. Everything else has to be named here:
 *  - `sessions`: that foreign key is RESTRICT. Its own children (PR links, commit links,
 *    transcript index) do cascade. Deleted BEFORE events, so a concurrent ingest batch
 *    either committed already (and its events are visible to the next statement) or blocks
 *    on its session row and then fails on the missing user;
 *  - `events`, `session_feedback`, `scores` and grants *targeting* the user, which have no
 *    foreign key at all;
 *  - ids inside `pr_rollups` arrays. The PR totals stay: they describe the PR;
 *  - audit rows where the user is the actor (their `audit_log_context` cascades). Rows
 *    where the user is only the target keep the actor's trail with `target_user_id` NULL;
 *  - the user's email and `[@login]` in the free text of anyone's audit row.
 *
 * `beforeCommit` gets the S3 keys the deleted rows pointed at and must store them
 * durably: after the commit nothing in the database knows them. If it throws, the
 * erasure rolls back.
 *
 * Returns false when the user was already gone, or withdrew the request in the meantime.
 */
export async function eraseUserRows(
  db: PrismaClient,
  userId: string,
  beforeCommit: (objectKeys: string[]) => Promise<void>,
): Promise<boolean> {
  return withTxRetry(() =>
    db.$transaction((tx) => eraseInTx(tx, userId, beforeCommit), {
      maxWait: 10_000,
      timeout: 600_000,
    }),
  );
}

/**
 * Postgres patterns for the ways an audit justification can name a person: their email as a whole
 * address, and the `[@login]` prefix of an access request. Matched case-insensitively.
 */
function personPatterns(user: { email: string | null; github_login: string | null }): string[] {
  const literal = (s: string) => s.replace(/[^A-Za-z0-9]/g, '\\$&');
  return [
    ...(user.email
      ? [`(?<![[:alnum:]._%+-])${literal(user.email)}(?![[:alnum:]-]|\\.[[:alnum:]])`]
      : []),
    ...(user.github_login ? [`\\[@${literal(user.github_login)}\\]`] : []),
  ];
}

async function eraseInTx(
  tx: Tx,
  userId: string,
  beforeCommit: (objectKeys: string[]) => Promise<void>,
): Promise<boolean> {
  // Before the user row, in the same order as every other caller, so they cannot deadlock.
  const admins = await lockActiveAdmins(tx);
  const [user] = await tx.$queryRaw<{ email: string | null; github_login: string | null }[]>`
    SELECT email, github_login FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
  if (!user) {
    return false;
  }
  // `cancelAccountDeletion` takes the same lock, so this answer cannot change any more.
  if ((await tx.deletionRequest.count({ where: { processedAt: null, userId } })) === 0) {
    return false;
  }
  // The request was checked too, but the other admins may have left since.
  if (admins.some((a) => a.id === userId) && wouldOrphanAdmins(admins, userId)) {
    throw new LastAdminErasureError();
  }

  const now = new Date();
  await tx.user.update({ data: { deactivatedAt: now }, where: { id: userId } });
  // Joins this transaction (a handle, not a client): consents first, then tokens.
  await revokeAllForUser(tx, userId, 'user_deleted', now);
  await tx.auditLog.deleteMany({ where: { actorUserId: userId } });
  for (const pattern of personPatterns(user)) {
    await tx.$executeRaw`
      UPDATE audit_log SET justification = regexp_replace(justification, ${pattern}, '[deleted account]', 'gi')
      WHERE justification ~* ${pattern}`;
  }

  // run-kind-exempt: GDPR erasure. Every row of the user goes, whatever kind of run made it.
  const sessions = await tx.$queryRaw<{ session_id: string; transcript_s3_key: string | null }[]>`
    DELETE FROM sessions WHERE user_id = ${userId}::uuid
    RETURNING session_id::text AS session_id, transcript_s3_key`;
  const sessionIds = sessions.map((s) => s.session_id);

  const scores = await tx.$queryRaw<{ rationale_ref: string | null }[]>`
    DELETE FROM scores
    WHERE subject_type = 'SESSION' AND subject_id = ANY(${sessionIds}::text[])
    RETURNING rationale_ref`;
  await tx.$executeRaw`
    DELETE FROM session_feedback
    WHERE user_id = ${userId}::uuid OR session_id = ANY(${sessionIds}::uuid[])`;
  await tx.$executeRaw`
    DELETE FROM access_grants
    WHERE target_user_id = ${userId}::uuid OR target_session_id = ANY(${sessionIds}::uuid[])`;
  await tx.$executeRaw`
    UPDATE pr_rollups SET
      contributing_user_ids = array_remove(contributing_user_ids, ${userId}::text),
      contributing_session_ids = ARRAY(
        SELECT id FROM unnest(contributing_session_ids) AS id
        WHERE id <> ALL(${sessionIds}::text[])
      )
    WHERE ${userId}::text = ANY(contributing_user_ids)`;

  // Most of a user's events sit in compressed chunks, where TimescaleDB aborts a DML
  // statement past 100k decompressed rows by default. user_id leads compress_segmentby,
  // so whole batches normally go without decompressing; this is for when they cannot.
  await tx.$executeRaw`SET LOCAL timescaledb.max_tuples_decompressed_per_dml_transaction = 0`;
  // run-kind-exempt: GDPR erasure, as above.
  await tx.$executeRaw`DELETE FROM events WHERE user_id = ${userId}::uuid`;

  await tx.user.delete({ where: { id: userId } });

  const objectKeys = [
    ...sessions.map((s) => s.transcript_s3_key),
    ...scores.map((s) => s.rationale_ref),
  ].filter((k): k is string => k !== null);
  await beforeCommit([...new Set(objectKeys)]);
  return true;
}

/**
 * Finishes erasures whose rows are gone: S3 objects, then the continuous aggregates.
 * Returns one message per erasure that is still incomplete.
 */
async function finishErasures(db: PrismaClient, s3: S3Deps, logger?: Logger): Promise<string[]> {
  const failures: string[] = [];
  const cleaned: string[] = [];
  let rowsGone = false;

  for (const { objectKeys, userId } of await listPendingErasures(s3)) {
    // The list is written before the commit. A user who still exists means the erasure
    // rolled back, and their objects must stay until it is retried.
    if (await db.user.findUnique({ select: { id: true }, where: { id: userId } })) {
      continue;
    }
    rowsGone = true;
    const failed = await deleteObjects(s3, objectKeys, logger);
    if (failed.size > 0) {
      failures.push(`${failed.size} stored objects of an erased user could not be deleted`);
    } else {
      cleaned.push(userId);
    }
  }

  if (rowsGone) {
    await refreshCaggs(db, logger);
  }
  for (const userId of cleaned) {
    await clearPendingErasure(s3, userId);
  }
  return failures;
}

/**
 * Processes pending DeletionRequest rows. For each: {@link eraseUserRows}, with the user's
 * S3 keys saved first (lib/pending-erasure.ts). Then {@link finishErasures} removes the
 * objects and refreshes the aggregates, for this run's users and for any an earlier run
 * could not finish.
 *
 * One failing request does not stop the others, but any failure marks the run `error`:
 * docs/slos.md treats every failure of this job as a P1.
 *
 * `withJobRun` prevents concurrent runs.
 */
export async function runDeletions(
  db: PrismaClient,
  s3: S3Client,
  bucket: string,
  logger?: Logger,
  sse?: SseRequest,
): Promise<void> {
  const jobName = 'run-deletions';
  const s3Deps: S3Deps = { bucket, client: s3 };

  await withJobRun(db, jobName, logger, async () => {
    // Nothing stops a user asking twice, and the second row goes with the user.
    const pending = await db.deletionRequest.findMany({
      distinct: ['userId'],
      orderBy: { id: 'asc' },
      where: { processedAt: null },
    });

    const failures: string[] = [];
    let deleted = 0;
    for (const req of pending) {
      try {
        const erased = await eraseUserRows(db, req.userId, (objectKeys) =>
          savePendingErasure(s3Deps, { objectKeys, userId: req.userId }, sse),
        );
        if (erased) {
          deleted++;
          logger?.info({ requestId: String(req.id) }, 'Deletion request processed');
        }
      } catch (err) {
        logger?.error({ err, requestId: String(req.id) }, 'Failed to process deletion request');
        failures.push(`request ${req.id}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    failures.push(...(await finishErasures(db, s3Deps, logger)));
    if (failures.length > 0) {
      throw new Error(failures.join('; '));
    }

    logger?.info({ deleted, jobName, total: pending.length }, 'Deletion job complete');
  });
}
