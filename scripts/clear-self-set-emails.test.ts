import { describe, expect, it } from 'bun:test';

import { findSelfSetEmails } from './clear-self-set-emails';

type User = { githubId: bigint | null; id: string; passwordHash: string | null };

const user = (id: string, over: Partial<User> = {}) => ({
  email: `${id}@corp.com`,
  githubId: 1n,
  githubLogin: id,
  id,
  passwordHash: null,
  ...over,
});

/** `edits` and `cleared` map a user to the id of their latest audit row of that kind. */
function dbWith(
  users: User[],
  edits: Record<string, bigint>,
  cleared: Record<string, bigint> = {},
  shares: Record<string, number> = {},
) {
  return {
    accessGrant: {
      groupBy: async () =>
        Object.entries(shares).map(([granteeUserId, n]) => ({
          _count: { _all: n },
          granteeUserId,
        })),
    },
    auditLog: {
      groupBy: async ({ by }: { by: string[] }) =>
        Object.entries(by[0] === 'actorUserId' ? edits : cleared).map(([who, id]) => ({
          _max: { id },
          [by[0] as string]: who,
        })),
    },
    user: { findMany: async () => users },
  } as never;
}

const ids = (accounts: { id: string }[]) => accounts.map((a) => a.id);

describe('findSelfSetEmails', () => {
  const users = [
    user('mallory'),
    user('pat', { passwordHash: 'x' }),
    user('nobody', { githubId: null }),
    user('ann'),
  ];
  const edits = { mallory: 5n, nobody: 7n, pat: 6n };

  it('clears only GitHub accounts without a password, and reports the rest', async () => {
    const r = await findSelfSetEmails(dbWith(users, edits, {}, { mallory: 2 }), {
      includeUnrecorded: false,
    });
    expect(ids(r.clear)).toEqual(['mallory']);
    expect(r.clear[0]?.liveShares).toBe(2);
    expect(ids(r.review)).toEqual(['pat', 'nobody']);
    expect(r.unrecorded).toBe(1);
  });

  it('adds accounts without a record only on request', async () => {
    const r = await findSelfSetEmails(dbWith(users, edits), { includeUnrecorded: true });
    expect(ids(r.clear)).toEqual(['mallory', 'ann']);
    expect(r.unrecorded).toBe(0);
  });

  it('leaves an account alone once cleared, unless it was edited again', async () => {
    const opts = { includeUnrecorded: true };
    const done = await findSelfSetEmails(dbWith([user('mallory')], edits, { mallory: 9n }), opts);
    expect(done).toEqual({ clear: [], review: [], unrecorded: 0 });
    const again = await findSelfSetEmails(dbWith([user('mallory')], edits, { mallory: 3n }), opts);
    expect(ids(again.clear)).toEqual(['mallory']);
  });
});
