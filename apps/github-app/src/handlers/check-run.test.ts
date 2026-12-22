import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';

import { type CheckRunPayload, handleCheckRun } from './check-run';

const logger = { info: vi.fn(), warn: vi.fn() } as unknown as Logger;

const REPO_ROW = {
  defaultBranch: 'main',
  firstSeenAt: new Date(0),
  githubId: 123n,
  githubName: 'widget',
  githubOwner: 'acme',
  id: 'repo-id',
};

function makeDb({
  repoFound = true,
  trackedPrs = [7],
  failureCount = 1,
  alreadyStored = false,
} = {}) {
  return {
    pRCheckRun: {
      count: vi.fn().mockResolvedValue(failureCount),
      createMany: vi.fn().mockResolvedValue({ count: alreadyStored ? 0 : 1 }),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    pRRollup: { updateMany: vi.fn().mockResolvedValue({ count: 1 }) },
    pullRequest: {
      findMany: vi.fn().mockResolvedValue(trackedPrs.map((prNumber) => ({ prNumber }))),
    },
    repo: { findMany: vi.fn().mockResolvedValue(repoFound ? [REPO_ROW] : []) },
  };
}

function payload(overrides: Partial<NonNullable<CheckRunPayload['check_run']>> = {}) {
  return {
    action: 'completed',
    check_run: {
      completed_at: '2026-01-02T00:10:00Z',
      conclusion: 'failure',
      head_sha: 'abc123',
      id: 991,
      name: 'ci/test',
      pull_requests: [{ number: 7 }],
      started_at: '2026-01-02T00:00:00Z',
      status: 'completed',
      ...overrides,
    },
    repository: { full_name: 'acme/widget', id: 123 },
  } as CheckRunPayload;
}

describe('handleCheckRun', () => {
  it('stores a per-run outcome row and recomputes the failure counter from rows', async () => {
    const db = makeDb({ failureCount: 2 });

    await handleCheckRun(payload(), db as never, logger);

    expect(db.pRCheckRun.createMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [
          expect.objectContaining({
            conclusion: 'failure',
            githubId: 991n,
            headSha: 'abc123',
            name: 'ci/test',
            prNumber: 7,
            repoId: 'repo-id',
            status: 'completed',
          }),
        ],
      }),
    );
    // Counter is derived (set), not incremented — redeliveries can't drift it.
    expect(db.pRRollup.updateMany).toHaveBeenCalledWith({
      data: { checkFailuresCount: 2 },
      where: { prNumber: 7, repoId: 'repo-id' },
    });
  });

  it('stores in-progress runs without touching the failure counter', async () => {
    const db = makeDb();

    await handleCheckRun(payload({ conclusion: null, status: 'in_progress' }), db as never, logger);

    expect(db.pRCheckRun.createMany).toHaveBeenCalled();
    expect(db.pRRollup.updateMany).not.toHaveBeenCalled();
  });

  it('recomputes the counter on success too (a re-run may have cleared failures)', async () => {
    const db = makeDb({ failureCount: 0 });

    await handleCheckRun(payload({ conclusion: 'success' }), db as never, logger);

    expect(db.pRRollup.updateMany).toHaveBeenCalledWith({
      data: { checkFailuresCount: 0 },
      where: { prNumber: 7, repoId: 'repo-id' },
    });
  });

  it('does not let a late in_progress delivery overwrite a completed run', async () => {
    const db = makeDb({ alreadyStored: true });

    await handleCheckRun(payload({ conclusion: null, status: 'in_progress' }), db as never, logger);

    expect(db.pRCheckRun.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ status: { not: 'completed' } }),
      }),
    );
  });

  it('skips PRs that are not tracked yet', async () => {
    const db = makeDb({ trackedPrs: [] });

    await handleCheckRun(payload(), db as never, logger);

    expect(db.pRCheckRun.createMany).not.toHaveBeenCalled();
    expect(db.pRRollup.updateMany).not.toHaveBeenCalled();
  });

  it('no-ops for unknown repos', async () => {
    const db = makeDb({ repoFound: false });

    await handleCheckRun(payload(), db as never, logger);

    expect(db.pRCheckRun.createMany).not.toHaveBeenCalled();
  });
});
