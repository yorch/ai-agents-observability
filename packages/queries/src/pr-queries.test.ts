import { describe, expect, it } from 'vitest';
import { getUserPRs } from './pr-queries';

const pr = (n: number, sessionIds: string[]) => ({
  prNumber: n,
  repo: { githubName: 'app', githubOwner: 'acme' },
  repoId: 'r',
  rollup: { contributingSessionIds: sessionIds, contributingUserIds: ['u'], totalCostUsd: '2.00' },
});

describe('getUserPRs totals', () => {
  // 30 PRs with one session each, all sharing one more.
  const rows = Array.from({ length: 30 }, (_, i) => pr(i + 1, [`s${i}`, 'shared']));
  const db = { pullRequest: { findMany: async () => rows } } as never;

  it('covers every matched PR on every page, counting a shared session once', async () => {
    const [first, second] = [await getUserPRs(db, 'u', 1), await getUserPRs(db, 'u', 2)];
    expect(first.items).toHaveLength(25);
    expect(second.items).toHaveLength(5);
    expect(first.totals).toEqual({ costUsd: 60, sessionCount: 31 });
    expect(second.totals).toEqual(first.totals);
  });
});
