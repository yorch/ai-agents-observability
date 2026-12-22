import type { PrismaClient } from '@ai-agents-observability/db';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({ getOrgTeams: vi.fn(), orgsOf: vi.fn() }));
vi.mock('@ai-agents-observability/github', () => ({
  createGitHubClient: () => ({
    paginate: async (_route: unknown, args: { username: string }) => github.orgsOf(args.username),
    rest: {
      orgs: {
        get: async ({ org }: { org: string }) => ({
          data: { login: org[0]?.toUpperCase() + org.slice(1) },
        }),
        listForUser: {},
      },
    },
  }),
  getOrgTeams: github.getOrgTeams,
  getTeamMembers: async () => [{ login: 'ann' }],
}));

import { runSyncTeams } from '../src/jobs/sync-teams';
import { fakeTransaction } from './helpers';

function makeDb() {
  const users = ['ann', 'bob', 'cat'].map((githubLogin) => ({ githubLogin, id: githubLogin }));
  const db = {
    $queryRaw: vi.fn(async () => [{ locked: true }]),
    $transaction: vi.fn(fakeTransaction),
    jobRun: { create: vi.fn(async () => ({ id: 1n })), update: vi.fn() },
    team: { upsert: vi.fn(async () => ({ id: 'team' })) },
    teamMember: { updateMany: vi.fn(), upsert: vi.fn() },
    user: { findMany: vi.fn(async () => users) },
  };
  return { asPrisma: db as unknown as PrismaClient, db };
}

describe('runSyncTeams', () => {
  beforeEach(() => {
    github.getOrgTeams.mockReset().mockResolvedValue([{ id: 1, name: 'Eng', slug: 'eng' }]);
    github.orgsOf.mockReset().mockResolvedValue([{ login: 'Acme' }, { login: 'other' }]);
  });

  it('syncs each org once, however many users share it', async () => {
    const { asPrisma, db } = makeDb();
    await runSyncTeams(asPrisma, 'tok', undefined);
    expect(github.getOrgTeams.mock.calls.map((c) => c[1])).toEqual(['Acme', 'other']);
    expect(db.team.upsert).toHaveBeenCalledTimes(2);
  });

  it('reads only the allowed org when one is configured', async () => {
    const { asPrisma, db } = makeDb();
    await runSyncTeams(asPrisma, 'tok', 'acme');
    expect(github.orgsOf).not.toHaveBeenCalled();
    expect(github.getOrgTeams.mock.calls.map((c) => c[1])).toEqual(['Acme']);
    expect(db.team.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: expect.objectContaining({ githubSlug: 'Acme/eng' }) }),
    );
  });

  it('carries on when one user cannot be looked up', async () => {
    github.orgsOf.mockRejectedValueOnce(new Error('404'));
    await runSyncTeams(makeDb().asPrisma, 'tok', undefined);
    expect(github.getOrgTeams).toHaveBeenCalledTimes(2);
  });

  it('warns once, not once per user, without a token', async () => {
    const warn = vi.fn();
    const logger = { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn };
    await runSyncTeams(makeDb().asPrisma, undefined, undefined, logger as never);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(github.getOrgTeams).not.toHaveBeenCalled();
  });
});
