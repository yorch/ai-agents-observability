import { describe, expect, it, vi } from 'vitest';

import { extractJiraKey, type PrUpsertDb, prState, upsertPullRequest } from './pr-upsert';

const repoPayload = {
  full_name: 'acme/widget',
  id: 123,
};

const prPayload = {
  additions: 10,
  base: { ref: 'main' },
  changed_files: 2,
  created_at: '2026-01-01T00:00:00Z',
  deletions: 3,
  draft: false,
  head: { ref: 'feature/OBS-42-add-widget' },
  html_url: 'https://github.com/acme/widget/pull/7',
  id: 456,
  labels: [{ name: 'enhancement' }],
  merged: false,
  number: 7,
  requested_reviewers: [{ login: 'reviewer' }],
  title: 'Add widget',
  user: { login: 'author' },
};

const REPO_ROW = {
  defaultBranch: 'main',
  firstSeenAt: new Date(0),
  githubId: 123n,
  githubName: 'widget',
  githubOwner: 'acme',
  id: 'repo-id',
};

function makeDb(overrides = {}): PrUpsertDb {
  return {
    // An untracked PR in a known repo; override for the other cases. Ordering and
    // repo identity are covered against Postgres in test/pr-loop.db.test.ts.
    pullRequest: {
      create: vi.fn().mockResolvedValue({}),
      findUnique: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn().mockResolvedValue({ count: 0 }),
    },
    repo: {
      findMany: vi.fn().mockResolvedValue([REPO_ROW]),
      update: vi.fn().mockResolvedValue({}),
    },
    user: {
      findUnique: vi.fn().mockResolvedValue({ id: 'user-id' }),
    },
    ...overrides,
  } as unknown as PrUpsertDb;
}

describe('extractJiraKey', () => {
  it('extracts the first Jira key from a branch name', () => {
    expect(extractJiraKey('feature/OBS-42-add-widget')).toBe('OBS-42');
  });

  it('supports project keys with digits', () => {
    expect(extractJiraKey('ABC1-999/fix')).toBe('ABC1-999');
  });

  it('returns null when no Jira key is present', () => {
    expect(extractJiraKey('feature/no-ticket')).toBeNull();
  });
});

describe('upsertPullRequest', () => {
  it('creates the pull request with mapped webhook fields', async () => {
    const db = makeDb();

    await upsertPullRequest(db, repoPayload, prPayload, 'OPEN');

    expect(db.user.findUnique).toHaveBeenCalledWith({ where: { githubLogin: 'author' } });
    expect(db.pullRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          authorGithubLogin: 'author',
          authorUserId: 'user-id',
          jiraKey: 'OBS-42',
          labels: ['enhancement'],
          prNumber: 7,
          repoId: 'repo-id',
          reviewerLogins: ['reviewer'],
          state: 'OPEN',
        }),
      }),
    );
  });

  it('handles deleted GitHub users as ghost authors', async () => {
    const db = makeDb();

    await upsertPullRequest(db, repoPayload, { ...prPayload, user: null }, 'CLOSED');

    expect(db.user.findUnique).not.toHaveBeenCalled();
    expect(db.pullRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          authorGithubLogin: 'ghost',
          authorUserId: null,
          state: 'CLOSED',
        }),
      }),
    );
  });

  it('falls back to the PR title, then body, for the Jira key', async () => {
    const db = makeDb();

    await upsertPullRequest(
      db,
      repoPayload,
      { ...prPayload, head: { ref: 'feature/no-ticket' }, title: 'OBS-77: add widget' },
      'OPEN',
    );
    expect(db.pullRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jiraKey: 'OBS-77' }) }),
    );

    await upsertPullRequest(
      db,
      repoPayload,
      {
        ...prPayload,
        body: 'Implements OBS-88 as discussed',
        head: { ref: 'feature/no-ticket' },
        title: 'add widget',
      },
      'OPEN',
    );
    expect(db.pullRequest.create).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ jiraKey: 'OBS-88' }) }),
    );
  });

  it('records the repo default branch when the payload carries it', async () => {
    const db = makeDb();

    await upsertPullRequest(db, { ...repoPayload, default_branch: 'trunk' }, prPayload, 'OPEN');

    expect(db.repo.update).toHaveBeenCalledWith({
      data: { defaultBranch: 'trunk' },
      where: { id: 'repo-id' },
    });
  });

  it('does not overwrite diff stats when the payload omits them (abbreviated PR objects)', async () => {
    const db = makeDb();
    const { additions, changed_files, deletions, ...slim } = prPayload;
    void additions;
    void changed_files;
    void deletions;

    await upsertPullRequest(db, repoPayload, slim as typeof prPayload, 'OPEN');

    const call = (db.pullRequest.updateMany as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as {
      data: Record<string, unknown>;
    };
    expect(call.data).not.toHaveProperty('linesAdded');
    expect(call.data).not.toHaveProperty('linesRemoved');
    expect(call.data).not.toHaveProperty('filesChanged');
  });

  it('retries once on a unique-constraint race', async () => {
    const db = makeDb({
      pullRequest: {
        create: vi.fn().mockRejectedValue(Object.assign(new Error('race'), { code: 'P2002' })),
        findUnique: vi.fn().mockResolvedValue(null),
        updateMany: vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 }),
      },
    });

    const result = await upsertPullRequest(db, repoPayload, prPayload, 'OPEN');

    expect(result).toEqual({ applied: true, prNumber: 7, repoId: 'repo-id' });
    expect(db.pullRequest.create).toHaveBeenCalledTimes(1);
    expect(db.pullRequest.updateMany).toHaveBeenCalledTimes(2);
  });

  it('reports a payload the tracked row has already moved past', async () => {
    const db = makeDb({
      pullRequest: {
        create: vi.fn(),
        findUnique: vi.fn().mockResolvedValue({ prNumber: 7 }),
        updateMany: vi.fn().mockResolvedValue({ count: 0 }),
      },
    });

    const result = await upsertPullRequest(db, repoPayload, prPayload, 'OPEN');

    expect(result.applied).toBe(false);
    expect(db.pullRequest.create).not.toHaveBeenCalled();
  });
});

describe('prState', () => {
  it('derives the state from full and abbreviated PR objects', () => {
    expect(prState({ merged: false, state: 'open' })).toBe('OPEN');
    expect(prState({ merged: false, state: 'closed' })).toBe('CLOSED');
    expect(prState({ merged: true, state: 'closed' })).toBe('MERGED');
    expect(prState({ merged_at: '2026-01-01T00:00:00Z', state: 'closed' })).toBe('MERGED');
  });
});
