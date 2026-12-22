import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { runSweepRetention } from '../src/jobs/sweep-retention';
import { makeMemoryS3 } from './helpers';

describe('orphan sweep', () => {
  it('spares an object too new to have been recorded on its session yet', async () => {
    const store = makeMemoryS3();
    const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);
    store.objects.set('transcripts/orphan', {
      body: new Uint8Array(),
      lastModified: minutesAgo(90),
    });
    store.objects.set('transcripts/fresh', { body: new Uint8Array(), lastModified: minutesAgo(1) });
    const jobRun = { create: vi.fn(async () => ({ id: 1n })), update: vi.fn(async () => ({})) };
    const lock = { $queryRaw: vi.fn(async () => [{ locked: true }]) };
    const db = {
      $executeRaw: vi.fn(async () => 0),
      $queryRaw: vi.fn(async () => []),
      $transaction: async (fn: (tx: typeof lock) => Promise<void>) => fn(lock),
      jobRun,
      session: { findMany: vi.fn(async () => []) },
    };

    await runSweepRetention(db as unknown as PrismaClient, store.client, 'transcripts', 365, 730);

    expect(jobRun.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'success' }) }),
    );
    expect([...store.objects.keys()]).toEqual(['transcripts/fresh']);
  });
});
