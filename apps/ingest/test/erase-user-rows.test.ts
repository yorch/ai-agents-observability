import type { PrismaClient } from '@ai-agents-observability/db';
import { describe, expect, it, vi } from 'vitest';

import { eraseUserRows } from '../src/jobs/run-deletions';

const USER = '00000000-0000-4000-8000-000000000001';

function fakeDb(failOn?: string) {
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
    $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
      calls.push(`raw:${strings.join('?').replace(/\s+/g, ' ').trim()}`);
      return [];
    }),
    auditLog: { deleteMany: step('auditLog.deleteMany') },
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
  it('locks the user, revokes OAuth access, deletes actor audit rows and the user in one transaction', async () => {
    const { calls, db, raw } = fakeDb();
    await eraseUserRows(db, USER);
    expect(raw.$transaction).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([
      'raw:SELECT id FROM users WHERE id = ?::uuid FOR NO KEY UPDATE',
      'user.deactivate',
      'consent.revoke',
      'token.revoke',
      'auditLog.deleteMany',
      'user.delete',
    ]);
  });

  it('delegates the revoke to revokeAllForUser (reason user_deleted, one shared timestamp)', async () => {
    const { args, db } = fakeDb();
    await eraseUserRows(db, USER);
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
    await expect(eraseUserRows(db, USER)).rejects.toThrow('boom user.delete');
  });
});
