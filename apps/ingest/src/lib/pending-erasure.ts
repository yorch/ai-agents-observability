import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command } from '@aws-sdk/client-s3';

import { putObject, type S3Deps, type SseRequest } from './s3';

/**
 * What is left to clean up outside the database once a user's rows are gone.
 *
 * Erasing the rows also erases the only list of that user's S3 objects. Deleting the
 * objects first is no answer: if the transaction then fails, the user is left half
 * erased. So the list is written here just before the transaction commits, and removed
 * only when everything in it is done. A crash, an S3 outage or a failed aggregate refresh
 * therefore leaves work the next `run-deletions` picks up, not data nobody can find.
 *
 * Outside `transcripts/`, which the orphan sweep of `sweep-retention` owns.
 */
export const PENDING_ERASURE_PREFIX = 'pending-erasures/';

export type PendingErasure = { objectKeys: string[]; userId: string };

function manifestKey(userId: string): string {
  return `${PENDING_ERASURE_PREFIX}${userId}.json`;
}

export async function savePendingErasure(
  deps: S3Deps,
  erasure: PendingErasure,
  sse: SseRequest | undefined,
): Promise<void> {
  await putObject(
    deps,
    manifestKey(erasure.userId),
    new TextEncoder().encode(JSON.stringify(erasure)),
    'application/json',
    undefined,
    sse,
  );
}

export async function listPendingErasures(deps: S3Deps): Promise<PendingErasure[]> {
  const keys: string[] = [];
  let token: string | undefined;
  do {
    const page = await deps.client.send(
      new ListObjectsV2Command({
        Bucket: deps.bucket,
        ContinuationToken: token,
        Prefix: PENDING_ERASURE_PREFIX,
      }),
    );
    keys.push(...(page.Contents ?? []).flatMap((o) => (o.Key ? [o.Key] : [])));
    token = page.NextContinuationToken;
  } while (token);

  const erasures: PendingErasure[] = [];
  for (const Key of keys) {
    const object = await deps.client.send(new GetObjectCommand({ Bucket: deps.bucket, Key }));
    erasures.push(JSON.parse((await object.Body?.transformToString()) ?? '') as PendingErasure);
  }
  return erasures;
}

export async function clearPendingErasure(deps: S3Deps, userId: string): Promise<void> {
  await deps.client.send(
    new DeleteObjectCommand({ Bucket: deps.bucket, Key: manifestKey(userId) }),
  );
}
