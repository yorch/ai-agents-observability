// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/grants.db.test.ts
// requestGrant / approveAllPending against the real audit_log.target_user_id foreign key.

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type ActionCtx, webActionPolicy } from '../src/ctx';
import { approveAllPending, requestGrant } from '../src/grants';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('grants vs the audit FK (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `gr-${Math.random().toString(36).slice(2, 10)}`;
  const ids: string[] = [];
  let requester = '';
  let approver = '';
  let live = '';
  let deactivated = '';
  const never = crypto.randomUUID();

  const ctxFor = (userId: string): ActionCtx => ({
    actor: { channel: { kind: 'web' }, userId },
    allRunsDb: () => db,
    db,
    meta: { ip: null, userAgent: null },
    now: () => new Date(),
    policy: webActionPolicy(),
  });
  const mk = async (name: string, extra: Record<string, unknown> = {}) => {
    const u = await db.user.create({
      data: { displayName: name, githubLogin: `${tag}-${name}`, orgRole: 'ORG_ADMIN', ...extra },
    });
    ids.push(u.id);
    return u.id;
  };
  const req = (target: string) =>
    requestGrant(ctxFor(requester), {
      justification: 'investigation',
      scope: 'USER_SESSIONS',
      targetUserId: target,
    });

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    requester = await mk('req');
    approver = await mk('apr');
    live = await mk('live');
    deactivated = await mk('deact', { deactivatedAt: new Date() });
  });

  afterAll(async () => {
    try {
      await db.accessGrant.deleteMany({ where: { granteeUserId: { in: ids } } });
      await db.auditLog.deleteMany({
        where: { OR: [{ actorUserId: { in: ids } }, { targetUserId: { in: ids } }] },
      });
      await db.user.deleteMany({ where: { id: { in: ids } } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  });

  it('live, deactivated and never-existing targets all succeed identically', async () => {
    const outs = [await req(live), await req(deactivated), await req(never)];
    for (const o of outs) {
      expect(o).toMatchObject({ ok: true });
    }
    const rows = await db.auditLog.findMany({
      where: { action: 'GRANT_REQUESTED', actorUserId: requester },
    });
    expect(rows).toHaveLength(3);
    expect(rows.filter((r) => r.targetUserId === null)).toHaveLength(1);
  });

  it('an erased target does not abort approve-all for the others', async () => {
    const ghost = await mk('ghost');
    await req(ghost);
    await db.accessGrant.deleteMany({
      where: { granteeUserId: requester, targetUserId: { not: ghost } },
    });
    await req(live);
    await db.user.delete({ where: { id: ghost } });
    ids.splice(ids.indexOf(ghost), 1);
    const out = await approveAllPending(ctxFor(approver), {});
    expect(out).toMatchObject({ ok: true, value: { approved: 1, skippedMissingTarget: 1 } });
    const dangling = await db.accessGrant.findFirst({ where: { targetUserId: ghost } });
    expect(dangling?.revokedAt).not.toBeNull();
    expect(dangling?.grantedAt).toBeNull();
  });
});
