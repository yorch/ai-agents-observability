import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { runSweepRetention } from '../src/jobs/sweep-retention';
import { makeMemoryS3 } from './helpers';

/** An install without expired sessions: every stored object is an orphan. */
function makeDb() {
  const jobRun = { create: vi.fn(async () => ({ id: 1n })), update: vi.fn(async () => ({})) };
  const lock = { $queryRaw: vi.fn(async () => [{ locked: true }]) };
  const db = {
    $executeRaw: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => []),
    $transaction: async (fn: (tx: typeof lock) => Promise<void>) => fn(lock),
    jobRun,
    session: { findMany: vi.fn(async () => []) },
  };
  return { db: db as unknown as PrismaClient, jobRun };
}

describe('orphan sweep', () => {
  it('spares an object too new to have been recorded on its session yet', async () => {
    const store = makeMemoryS3();
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    store.objects.set('transcripts/orphan', {
      body: new Uint8Array(),
      lastModified: minutesAgo(90),
    });
    store.objects.set('transcripts/fresh', { body: new Uint8Array(), lastModified: minutesAgo(1) });
    const { db, jobRun } = makeDb();

    await runSweepRetention(db, store.client, 'transcripts', 365, 730);

    expect(jobRun.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'success' }) }),
    );
    expect([...store.objects.keys()]).toEqual(['transcripts/fresh']);
  });

  it('is partial, not failed, when some orphans were deleted and one was not', async () => {
    const store = makeMemoryS3();
    for (const key of ['transcripts/a', 'transcripts/b', 'transcripts/stuck']) {
      store.objects.set(key, { body: new Uint8Array(), lastModified: new Date(0) });
    }
    store.undeletable.add('transcripts/stuck');
    const { db, jobRun } = makeDb();

    await runSweepRetention(db, store.client, 'transcripts', 365, 730);

    expect(jobRun.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorText: '1 of 3 transcripts failed. Check the ingest logs.',
        }),
      }),
    );
  });
});
