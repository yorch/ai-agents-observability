import { describe, expect, it, vi } from 'vitest';

import { backfillPRLinks, matchableHeadBranch } from './backfill-pr-links';

type BackfillDb = Parameters<typeof backfillPRLinks>[0];

function makeDb(sessionIds: string[]) {
  return {
    pullRequest: {},
    session: {
      findMany: vi.fn().mockResolvedValue(sessionIds.map((sessionId) => ({ sessionId }))),
    },
    sessionPRLink: {
      createMany: vi.fn().mockResolvedValue({ count: sessionIds.length }),
    },
  } as unknown as BackfillDb;
}

describe('backfillPRLinks', () => {
  it('links matching branch sessions found in the PR lookback window', async () => {
    const db = makeDb(['s1', 's2']);
    const openedAt = new Date('2026-01-08T00:00:00Z');

    const count = await backfillPRLinks(db, 'repo-id', 42, 'feature/widget', openedAt);

    expect(count).toBe(2);
    expect(db.session.findMany).toHaveBeenCalledWith({
      select: { sessionId: true },
      where: {
        OR: [{ gitBranch: 'feature/widget' }],
        prLinks: { none: { prNumber: 42, repoId: 'repo-id' } },
        repoId: 'repo-id',
        startedAt: { gte: new Date('2026-01-01T00:00:00Z') },
      },
    });
    expect(db.sessionPRLink.createMany).toHaveBeenCalledWith({
      data: [
        {
          linkSource: 'WEBHOOK_RECONCILE',
          prNumber: 42,
          repoId: 'repo-id',
          sessionId: 's1',
        },
        {
          linkSource: 'WEBHOOK_RECONCILE',
          prNumber: 42,
          repoId: 'repo-id',
          sessionId: 's2',
        },
      ],
      skipDuplicates: true,
    });
  });

  it('does not write links when no sessions match', async () => {
    const db = makeDb([]);

    const count = await backfillPRLinks(db, 'repo-id', 42, 'feature/widget', null);

    expect(count).toBe(0);
    expect(db.sessionPRLink.createMany).not.toHaveBeenCalled();
  });

  it('uses the epoch as the lower bound when PR opened_at is missing', async () => {
    const db = makeDb([]);

    await backfillPRLinks(db, 'repo-id', 42, 'feature/widget', null);

    expect(db.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          startedAt: { gte: new Date(0) },
        }),
      }),
    );
  });

  it('also matches sessions by commit SHA when the PR commit list is provided', async () => {
    const db = makeDb(['s1']);
    const openedAt = new Date('2026-01-08T00:00:00Z');

    const count = await backfillPRLinks(db, 'repo-id', 42, 'feature/widget', openedAt, {
      commitShas: ['abc123', 'def456'],
    });

    expect(count).toBe(1);
    expect(db.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [{ gitBranch: 'feature/widget' }, { gitCommit: { in: ['abc123', 'def456'] } }],
        }),
      }),
    );
  });

  it('honours a configured lookback window', async () => {
    const db = makeDb([]);
    const openedAt = new Date('2026-01-08T00:00:00Z');

    await backfillPRLinks(db, 'repo-id', 42, 'feature/widget', openedAt, { lookbackDays: 14 });

    expect(db.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          startedAt: { gte: new Date('2025-12-25T00:00:00Z') },
        }),
      }),
    );
  });
});

describe('matchableHeadBranch', () => {
  const repo = { default_branch: 'main', id: 1 };

  it('returns the branch of a PR opened from the same repository', () => {
    expect(matchableHeadBranch({ ref: 'feat/x', repo: { id: 1 } }, repo)).toBe('feat/x');
  });

  it('returns null for a fork, a deleted fork and the default branch', () => {
    expect(matchableHeadBranch({ ref: 'feat/x', repo: { id: 2 } }, repo)).toBeNull();
    expect(matchableHeadBranch({ ref: 'feat/x', repo: null }, repo)).toBeNull();
    expect(matchableHeadBranch({ ref: 'main', repo: { id: 1 } }, repo)).toBeNull();
  });

  it('falls back to commit SHAs only, or to nothing, without a branch', async () => {
    const db = makeDb(['s1']);
    await backfillPRLinks(db, 'repo-id', 42, null, null, { commitShas: ['abc'] });
    expect(db.session.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ OR: [{ gitCommit: { in: ['abc'] } }] }),
      }),
    );

    const none = makeDb(['s1']);
    expect(await backfillPRLinks(none, 'repo-id', 42, null, null)).toBe(0);
    expect(none.session.findMany).not.toHaveBeenCalled();
  });
});
