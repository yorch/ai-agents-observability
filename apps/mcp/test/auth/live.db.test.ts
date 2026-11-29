// NEVER run this against a production (or any shared) database: it creates and DELETES
// rows by broad predicates. CI's throwaway timescale service container is the only
// intended target.
// DB-gated tests of assertLiveInTx against REAL Postgres (docs/mcp/REVIEW-db.md B2, M2).
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/auth/live.db.test.ts

import { type ActionCtx, setOrgRole, webActionPolicy } from '@ai-agents-observability/actions';
import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { assertLiveInTx } from '../../src/auth/live';
import type { McpPrincipal } from '../../src/auth/verify';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN_DB_TESTS)('assertLiveInTx (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `live-${Math.random().toString(36).slice(2, 10)}`;
  const userIds: string[] = [];
  let clientId: string;

  type Seed = { principal: McpPrincipal; jti: string; familyId: string };

  async function seedAdmin(name: string, orgRole: 'ORG_ADMIN' | 'MEMBER' = 'ORG_ADMIN') {
    const u = await db.user.create({
      data: { displayName: name, githubLogin: `${tag}-${name}`, orgRole },
    });
    userIds.push(u.id);
    return u.id;
  }

  async function seedToken(userId: string): Promise<Seed> {
    const jti = crypto.randomUUID();
    const familyId = crypto.randomUUID();
    await db.oAuthToken.create({
      data: {
        absoluteExpiresAt: new Date(Date.now() + 3_600_000),
        audience: 'aud',
        clientId,
        expiresAt: new Date(Date.now() + 600_000),
        familyId,
        id: jti,
        kind: 'ACCESS',
        scope: 'admin:write',
        userId,
      },
    });
    return {
      familyId,
      jti,
      principal: {
        channel: { clientId, familyId, jti, kind: 'mcp', scopes: new Set(['admin:write']) },
        orgRole: 'ORG_ADMIN',
        userId,
      } as McpPrincipal,
    };
  }

  /** What the pipeline does: one transaction, assertLiveInTx first, domain fn on the same tx. */
  function pipelineTx<T>(seed: Seed, fn: (ctx: ActionCtx) => Promise<T>, gap = 0): Promise<T> {
    return db.$transaction(
      async (rawTx) => {
        await assertLiveInTx(rawTx, seed.principal, null);
        if (gap) {
          await new Promise((r) => setTimeout(r, gap));
        }
        const joined = new Proxy(rawTx, {
          get: (t, p) =>
            p === '$transaction'
              ? (f: (x: unknown) => unknown) => f(rawTx)
              : (t as unknown as Record<string | symbol, unknown>)[p],
        }) as unknown as PrismaClient;
        return fn({
          actor: { channel: seed.principal.channel, userId: seed.principal.userId },
          allRunsDb: () => joined,
          db: joined,
          meta: { ip: null, userAgent: null },
          now: () => new Date(),
          policy: { ...webActionPolicy(), allowOrgAdminPromotion: false },
        });
      },
      { timeout: 20_000 },
    );
  }

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    clientId = (
      await db.oAuthClient.create({
        data: { clientName: `${tag}-client`, grantTypes: [], redirectUris: [] },
      })
    ).id;
  });

  afterAll(async () => {
    try {
      await db.auditLog.deleteMany({
        where: { OR: [{ actorUserId: { in: userIds } }, { targetUserId: { in: userIds } }] },
      });
      await db.oAuthClient.deleteMany({ where: { id: clientId } });
      await db.user.deleteMany({ where: { id: { in: userIds } } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  });

  it('two admins running admin_set_org_role through the pipeline transaction never deadlock', async () => {
    const a = await seedAdmin('a');
    const b = await seedAdmin('b');
    const target1 = await seedAdmin('t1', 'MEMBER');
    const target2 = await seedAdmin('t2', 'MEMBER');
    const sa = await seedToken(a);
    const sb = await seedToken(b);
    for (let round = 0; round < 10; round++) {
      const results = await Promise.allSettled([
        pipelineTx(sa, (ctx) => setOrgRole(ctx, { role: 'MEMBER', userId: target1 }), 30),
        pipelineTx(sb, (ctx) => setOrgRole(ctx, { role: 'MEMBER', userId: target2 }), 30),
      ]);
      expect(
        results.filter((r) => r.status === 'rejected'),
        `round ${round}`,
      ).toEqual([]);
    }
  }, 60_000);

  it('M2: the token row is locked FOR SHARE, so a revocation waits for the in-flight write', async () => {
    const u = await seedAdmin('m2', 'MEMBER');
    const s = await seedToken(u);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let entered: () => void = () => undefined;
    const inside = new Promise<void>((r) => {
      entered = r;
    });
    const write = db.$transaction(
      async (tx) => {
        await assertLiveInTx(tx, s.principal, null);
        entered();
        await gate;
      },
      { timeout: 20_000 },
    );
    await inside;
    let revoked = false;
    const revoke = db.oAuthToken
      .updateMany({
        data: { revokedAt: new Date(), revokedReason: 'user_revoked' },
        where: { familyId: s.familyId, revokedAt: null },
      })
      .then(() => {
        revoked = true;
      });
    await new Promise((r) => setTimeout(r, 400));
    expect(revoked).toBe(false); // blocked behind the write's FOR SHARE
    release();
    await write;
    await revoke;
    expect(revoked).toBe(true);
    // And once revoked, the live check refuses.
    await expect(
      db.$transaction((tx) => assertLiveInTx(tx, s.principal, null)),
    ).rejects.toMatchObject({ code: 'forbidden' });
  }, 30_000);
});
