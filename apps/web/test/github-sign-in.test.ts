import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn() } }));

import type { ExternalIdentity } from '@ai-agents-observability/auth';
import type { PrismaClient } from '@ai-agents-observability/db';

import { signInGitHubUser } from '../src/lib/github-sign-in';

type Row = {
  deactivatedAt: Date | null;
  displayName: string | null;
  email: string | null;
  githubId: bigint | null;
  githubLogin: string | null;
  id: string;
  passwordHash: string | null;
};

let rows: Row[];
let failures: unknown[];

const user = (over: Partial<Row>): Row => ({
  deactivatedAt: null,
  displayName: null,
  email: null,
  githubId: null,
  githubLogin: null,
  id: 'u',
  passwordHash: null,
  ...over,
});

/** ILIKE, as Prisma's insensitive `equals` runs it: `_` matches any character. */
const ilike = (value: string | null, pattern: string) =>
  value !== null &&
  new RegExp(`^${pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replaceAll('_', '.')}$`, 'i').test(
    value,
  );

/** Enforces the same unique columns as the real table. */
function write(id: string, data: Partial<Row>) {
  const failure = failures.shift();
  if (failure) {
    throw failure;
  }
  for (const col of ['email', 'githubId', 'githubLogin'] as const) {
    const value = data[col];
    if (value != null && rows.some((r) => r.id !== id && r[col] === value)) {
      throw Object.assign(new Error(`unique ${col}`), { code: 'P2002' });
    }
  }
}

const db = {
  $transaction: (fn: (tx: unknown) => unknown) => fn(db),
  user: {
    create: async ({ data }: { data: Partial<Row> }) => {
      write('new', data);
      const row = user({ ...data, id: 'new' });
      rows.push(row);
      return row;
    },
    findMany: async ({ where }: { where: Record<string, { equals: string }> }) => {
      const [[col, { equals }]] = Object.entries(where) as [
        ['email' | 'githubLogin', { equals: string }],
      ];
      return rows.filter((r) => ilike(r[col], equals));
    },
    findUnique: async ({ where }: { where: { githubId: bigint } }) =>
      rows.find((r) => r.githubId === where.githubId) ?? null,
    update: async ({ data, where }: { data: Partial<Row>; where: { id: string } }) => {
      write(where.id, data);
      const row = rows.find((r) => r.id === where.id) as Row;
      return Object.assign(row, data);
    },
    updateMany: async ({
      data,
      where,
    }: {
      data: Partial<Row>;
      where: { id: { in: string[] } };
    }) => {
      for (const r of rows.filter((x) => where.id.in.includes(x.id))) {
        Object.assign(r, data);
      }
    },
  },
};

const signIn = (over: Partial<ExternalIdentity> & { login?: string } = {}) => {
  const { login = 'carol', ...rest } = over;
  return signInGitHubUser(
    db as unknown as PrismaClient,
    {
      display_name: 'Carol',
      email: 'Carol@Corp.com',
      external_id: '7',
      raw: { login },
      ...rest,
    } as ExternalIdentity,
  );
};
const byId = (id: string) => rows.find((r) => r.id === id);

beforeEach(() => {
  rows = [];
  failures = [];
});

describe('signInGitHubUser', () => {
  it('creates the account with a lowercase email', async () => {
    expect(await signIn()).toEqual({ githubLogin: 'carol', ok: true, userId: 'new' });
    expect(byId('new')).toMatchObject({ email: 'carol@corp.com', githubId: 7n });
  });

  it('signs the owner in when another account holds the address, and hands nothing over', async () => {
    rows = [user({ email: 'CAROL@corp.com', githubId: 1n, githubLogin: 'mallory', id: 'm' })];
    expect(await signIn()).toMatchObject({ ok: true, userId: 'new' });
    expect(byId('new')?.email).toBeNull();
    expect(byId('m')).toMatchObject({ email: 'CAROL@corp.com', githubId: 1n });
  });

  it('never links to a password account that has the same address', async () => {
    rows = [user({ email: 'carol@corp.com', id: 'p', passwordHash: 'h' })];
    expect(await signIn()).toMatchObject({ userId: 'new' });
    expect(byId('p')?.githubId).toBeNull();
  });

  it('follows a rename and frees a login that GitHub gave to someone else', async () => {
    rows = [
      user({ githubId: 1n, githubLogin: 'Carol', id: 'stale' }),
      user({ githubId: 7n, githubLogin: 'carol-old', id: 'c' }),
      user({ githubId: 2n, githubLogin: 'car0l', id: 'other' }),
    ];
    expect(await signIn()).toMatchObject({ ok: true, userId: 'c' });
    expect(byId('c')?.githubLogin).toBe('carol');
    expect(byId('stale')?.githubLogin).toBeNull();
    expect(byId('other')?.githubLogin).toBe('car0l');
  });

  it('is not misled by `_` matching any character', async () => {
    rows = [user({ email: 'aXb@corp.com', githubId: 1n, githubLogin: 'x', id: 'o' })];
    await signIn({ email: 'a_b@corp.com' });
    expect(byId('new')?.email).toBe('a_b@corp.com');
  });

  it('keeps the display name the user chose, and fills in a missing one', async () => {
    rows = [user({ displayName: 'Caz', githubId: 7n, githubLogin: 'carol', id: 'c' })];
    await signIn();
    expect(byId('c')?.displayName).toBe('Caz');
    rows = [user({ githubId: 7n, githubLogin: 'carol', id: 'c' })];
    await signIn();
    expect(byId('c')?.displayName).toBe('Carol');
  });

  it('updates the email from GitHub, but never to nothing and never on a password account', async () => {
    const own = { email: 'old@corp.com', githubId: 7n, githubLogin: 'carol', id: 'c' };
    rows = [user(own)];
    await signIn({ email: null });
    expect(byId('c')?.email).toBe('old@corp.com');
    await signIn();
    expect(byId('c')?.email).toBe('carol@corp.com');
    rows = [user({ ...own, passwordHash: 'h' })];
    await signIn();
    expect(byId('c')?.email).toBe('old@corp.com');
  });

  it('refuses a deactivated account without writing to it', async () => {
    rows = [
      user({ deactivatedAt: new Date(), email: 'old@corp.com', githubId: 7n, id: 'c' }),
      user({ githubLogin: 'carol', id: 'stale' }),
    ];
    const before = structuredClone(rows);
    expect(await signIn()).toEqual({ ok: false, reason: 'account_deactivated', userId: 'c' });
    expect(rows).toEqual(before);
  });

  it('retries once when a concurrent sign-in wins, and passes other errors on', async () => {
    failures = [Object.assign(new Error('unique'), { code: 'P2002' })];
    expect(await signIn()).toMatchObject({ ok: true });
    failures = [new Error('db down')];
    await expect(signIn()).rejects.toThrow('db down');
  });
});
