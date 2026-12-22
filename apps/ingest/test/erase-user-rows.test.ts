import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { eraseUserRows } from '../src/jobs/run-deletions';

const USER = '00000000-0000-4000-8000-000000000001';

const ADMINS = [{ id: 'someone-else' }];
const noop = async () => {};

function fakeDb(failOn?: string, admins: { id: string }[] = ADMINS, pending = 1) {
  const calls: string[] = [];
  const args: Record<string, unknown> = {};
  const step = (name: string) => async (a?: unknown) => {
    calls.push(name);
    args[name] = a;
    if (name === failOn) {
      throw new Error(`boom ${name}`);
    }
    return { count: 1 };
  };
  const tx = {
    $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
      calls.push(`raw:${strings.join('?').replace(/\s+/g, ' ').trim()}`);
      return 0;
    }),
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join('?').replace(/\s+/g, ' ').trim();
      calls.push(`raw:${sql}`);
      if (sql.includes("org_role = 'ORG_ADMIN'")) {
        return admins;
      }
      return sql.startsWith('SELECT email, github_login FROM users')
        ? [{ email: null, github_login: null }]
        : [];
    }),
    auditLog: { deleteMany: step('auditLog.deleteMany') },
    deletionRequest: { count: async () => pending },
    oAuthConsent: { updateMany: step('consent.revoke') },
    oAuthToken: { updateMany: step('token.revoke') },
    user: { delete: step('user.delete'), update: step('user.deactivate') },
  };
  const db = {
    $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
  };
  return { args, calls, db: db as unknown as PrismaClient, raw: db };
}

describe('eraseUserRows (REVIEW-db m7)', () => {
  // What the statements do to real rows is run-deletions.db.test.ts. This pins the order,
  // which is about concurrent writers and so not visible in an end state.
  it('locks first, deletes sessions before events, and saves the S3 keys last', async () => {
    const { calls, db, raw } = fakeDb();
    await eraseUserRows(db, USER, async () => {
      calls.push('beforeCommit');
    });
    expect(raw.$transaction).toHaveBeenCalledTimes(1);
    const at = (needle: string) => {
      const i = calls.findIndex((c) => c.includes(needle));
      expect(i, needle).toBeGreaterThanOrEqual(0);
      return i;
    };
    const order = [
      "org_role = 'ORG_ADMIN'",
      'WHERE id = ?::uuid FOR UPDATE',
      'user.deactivate',
      'consent.revoke',
      'token.revoke',
      'auditLog.deleteMany',
      'DELETE FROM sessions',
      'DELETE FROM events',
      'user.delete',
      'beforeCommit',
    ].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it('refuses to erase the last active org admin, before writing anything', async () => {
    const { calls, db } = fakeDb(undefined, [{ id: USER }]);
    await expect(eraseUserRows(db, USER, noop)).rejects.toThrow('last active org admin');
    expect(calls).toHaveLength(2);
  });

  it('leaves everything alone when the request was withdrawn after the job read it', async () => {
    const { calls, db } = fakeDb(undefined, ADMINS, 0);
    expect(await eraseUserRows(db, USER, noop)).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it('rolls back when the S3 keys cannot be saved', async () => {
    const { db } = fakeDb();
    const failing = async () => {
      throw new Error('s3 down');
    };
    await expect(eraseUserRows(db, USER, failing)).rejects.toThrow('s3 down');
  });

  it('delegates the revoke to revokeAllForUser (reason user_deleted, one shared timestamp)', async () => {
    const { args, db } = fakeDb();
    await eraseUserRows(db, USER, noop);
    const deact = args['user.deactivate'] as { data: { deactivatedAt: Date } };
    expect(args['consent.revoke']).toEqual({
      data: { revokedAt: deact.data.deactivatedAt },
      where: { revokedAt: null, userId: USER },
    });
    expect(args['token.revoke']).toEqual({
      data: { revokedAt: deact.data.deactivatedAt, revokedReason: 'user_deleted' },
      where: { revokedAt: null, userId: USER },
    });
  });

  it('propagates a failure so the transaction rolls back', async () => {
    const { db } = fakeDb('user.delete');
    await expect(eraseUserRows(db, USER, noop)).rejects.toThrow('boom user.delete');
  });
});
