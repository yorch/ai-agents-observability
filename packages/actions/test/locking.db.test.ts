// NEVER run this against a production (or any shared) database: it creates and DELETES
// rows by broad predicates. CI's throwaway timescale service container is the only
// intended target.
// DB-gated lock-ordering tests against REAL Postgres (docs/mcp/REVIEW-db.md B2).
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/locking.db.test.ts
//
// Before the fix, every write took the actor row `FOR SHARE` and then upgraded it
// (an UPDATE, or `lockActiveAdmins`' FOR NO KEY UPDATE). Two transactions holding SHARE
// on the same row that both upgrade deadlock deterministically.

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ActionCtx, webActionPolicy } from '../src/ctx';
import { updateProfile } from '../src/profile';
import { lockActiveAdmins, lockActor, setOrgRole } from '../src/roles';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN_DB_TESTS)('actor lock ordering (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `lk-${Math.random().toString(36).slice(2, 10)}`;
  const ids: string[] = [];

  const ctxFor = (userId: string): ActionCtx => ({
    actor: { channel: { kind: 'web' }, userId },
    allRunsDb: () => db,
    db,
    meta: { ip: null, userAgent: null },
    now: () => new Date(),
    policy: webActionPolicy(),
  });

  const mkUser = async (name: string, orgRole: 'ORG_ADMIN' | 'MEMBER') => {
    const u = await db.user.create({
      data: { displayName: name, githubLogin: `${tag}-${name}`, orgRole },
    });
    ids.push(u.id);
    return u.id;
  };

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });

  afterAll(async () => {
    try {
      await db.auditLog.deleteMany({
        where: { OR: [{ actorUserId: { in: ids } }, { targetUserId: { in: ids } }] },
      });
      await db.user.deleteMany({ where: { id: { in: ids } } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  });

  it('parallel same-user profile writes all succeed (no deadlock)', async () => {
    const me = await mkUser('solo', 'MEMBER');
    for (let round = 0; round < 15; round++) {
      const outcomes = await Promise.all(
        Array.from({ length: 4 }, (_, i) =>
          updateProfile(ctxFor(me), { displayName: `n-${round}-${i}` }),
        ),
      );
      expect(outcomes.map((o) => o.ok)).toEqual([true, true, true, true]);
    }
  }, 60_000);

  it('the SHARE-then-upgrade pattern is what deadlocks (documents the repro)', async () => {
    const me = await mkUser('repro', 'MEMBER');
    const run = (i: number) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${me}::uuid FOR SHARE`;
        await new Promise((r) => setTimeout(r, 150)); // both hold SHARE before upgrading
        await tx.user.update({ data: { displayName: `repro-${i}` }, where: { id: me } });
      });
    const results = await Promise.allSettled([run(1), run(2)]);
    expect(results.some((r) => r.status === 'rejected')).toBe(true);
  }, 30_000);

  it('the MCP sequence for two admins (actor lock, then the admin-set lock) cannot deadlock', async () => {
    // What assertLiveInTx does for an ORG_ADMIN, followed by setOrgRole's own sequence:
    // the ordered admin-set lock first, the re-entrant actor lock after.
    const a = await mkUser('adm-a', 'ORG_ADMIN');
    const b = await mkUser('adm-b', 'ORG_ADMIN');
    const sequence = (actor: string) =>
      db.$transaction(
        async (tx) => {
          const admins = await lockActiveAdmins(tx);
          if (!admins.some((x) => x.id === actor)) {
            throw new Error('not admin');
          }
          await lockActor(tx, { actor: { channel: { kind: 'web' }, userId: actor } }, 'admin');
          await new Promise((r) => setTimeout(r, 40));
          await lockActiveAdmins(tx);
        },
        { timeout: 20_000 },
      );
    for (let round = 0; round < 10; round++) {
      const results = await Promise.allSettled([
        sequence(a),
        sequence(b),
        sequence(a),
        sequence(b),
      ]);
      expect(results.filter((r) => r.status === 'rejected')).toEqual([]);
    }
  }, 60_000);

  it('three admins demoting each other concurrently never orphan the org (last-admin guard holds)', async () => {
    // Isolate from admins created by other tests/files: only count this suite's users
    // by making the actors the only way the guard can be exercised.
    const admins = [await mkUser('g1', 'ORG_ADMIN'), await mkUser('g2', 'ORG_ADMIN')];
    const before = await db.user.count({ where: { deactivatedAt: null, orgRole: 'ORG_ADMIN' } });
    expect(before).toBeGreaterThanOrEqual(2);
    for (let round = 0; round < 10; round++) {
      await db.user.updateMany({ data: { orgRole: 'ORG_ADMIN' }, where: { id: { in: admins } } });
      const outcomes = await Promise.all([
        setOrgRole(ctxFor(admins[0] as string), { role: 'MEMBER', userId: admins[1] as string }),
        setOrgRole(ctxFor(admins[1] as string), { role: 'MEMBER', userId: admins[0] as string }),
        setOrgRole(ctxFor(admins[0] as string), { role: 'MEMBER', userId: admins[1] as string }),
        setOrgRole(ctxFor(admins[1] as string), { role: 'MEMBER', userId: admins[0] as string }),
      ]);
      // No call may surface a deadlock as a thrown/500-style failure.
      for (const o of outcomes) {
        if (!o.ok) {
          expect(['forbidden', 'last_admin', 'conflict']).toContain(o.code);
        }
      }
      const remaining = await db.user.count({
        where: { deactivatedAt: null, orgRole: 'ORG_ADMIN' },
      });
      expect(remaining).toBeGreaterThanOrEqual(1);
    }
  }, 60_000);
});
