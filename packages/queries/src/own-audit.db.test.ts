// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run src/own-audit.db.test.ts

import { type AuditAction, createClient, type PrismaClient } from '@ai-agents-observability/db';
import { auditUserRef } from '@ai-agents-observability/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureQueries } from './db';
import { listOwnAuditActions, listOwnAuditLog } from './me-read-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('own audit feed (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `oa-${Math.random().toString(36).slice(2, 10)}`;
  const mine = crypto.randomUUID();
  const theirs = crypto.randomUUID();
  let me = '';
  let other = '';
  let client = '';
  let n = 0;
  const all = { limit: 50, offset: 0 };

  const write = (data: Record<string, unknown> & { action: AuditAction }) =>
    db.auditLog.create({ data: { ts: new Date(Date.UTC(2026, 0, 1, 0, n++)), ...data } as never });
  const session = (sessionId: string, userId: string) =>
    db.session.create({
      data: {
        lastEventAt: new Date('2026-03-01'),
        // A CI run: whose session it is does not depend on the kind of run.
        runKind: 'CI',
        sessionId,
        startedAt: new Date('2026-03-01'),
        status: 'COMPLETED',
        userId,
      } as never,
    });

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    me = (await db.user.create({ data: { githubLogin: `${tag}-me` } })).id;
    // No GitHub login: the actor used to show as a dash.
    other = (await db.user.create({ data: { displayName: 'Ines', email: `${tag}@x.example` } })).id;
    await session(mine, me);
    await session(theirs, other);
    client = (
      await db.oAuthClient.create({
        data: { clientName: 'Desk agent', redirectUris: ['http://127.0.0.1/cb'] } as never,
      })
    ).id;

    await write({ action: 'VIEW_SESSION', targetUserId: me });
    await write({
      action: 'VIEW_TRANSCRIPT',
      actorUserId: other,
      context: { create: { channel: 'MCP', clientId: client } },
      targetSessionId: mine,
      targetUserId: me,
    });
    // The owner's own share names the recipient as the target.
    await write({
      action: 'GRANT_APPROVED',
      actorUserId: me,
      targetSessionId: mine,
      targetUserId: other,
    });
    await write({
      action: 'GRANT_APPROVED',
      actorUserId: other,
      justification: `Approved access for ${auditUserRef(other)}`,
      targetUserId: me,
    });
    // Not about the caller: what they did to somebody else.
    await write({
      action: 'VIEW_SESSION',
      actorUserId: me,
      targetSessionId: theirs,
      targetUserId: other,
    });
    await write({ action: 'ROLE_GRANT', actorUserId: me, targetUserId: other });
  });

  afterAll(async () => {
    const ids = [me, other];
    await db.auditLog.deleteMany({
      where: { OR: [{ actorUserId: { in: ids } }, { targetUserId: { in: ids } }] },
    });
    await db.oAuthClient.deleteMany({ where: { id: client } });
    await db.session.deleteMany({ where: { sessionId: { in: [mine, theirs] } } });
    await db.user.deleteMany({ where: { id: { in: ids } } });
    await db.$disconnect();
  });

  it('has the rows about the caller and their own shares, newest first, and nothing else', async () => {
    const { people, rows, total } = await listOwnAuditLog(me, all);
    expect(total).toBe(4);
    expect(rows.map((r) => r.action)).toEqual([
      'GRANT_APPROVED',
      'GRANT_APPROVED',
      'VIEW_TRANSCRIPT',
      'VIEW_SESSION',
    ]);
    expect(people.get(other)).toMatchObject({ displayName: 'Ines' });
    expect(rows[1]).toMatchObject({
      actorUserId: me,
      ownSession: true,
      target: { displayName: 'Ines' },
      targetSessionId: mine,
    });
    expect(rows[2]).toMatchObject({
      actor: { displayName: 'Ines', githubLogin: null },
      target: null,
      via: 'Desk agent',
    });
    // Written by the system.
    expect(rows[3]).toMatchObject({ actor: null, actorUserId: null });
  });

  it('gives a recipient the share, on a session that is not theirs', async () => {
    const { rows } = await listOwnAuditLog(other, { ...all, action: 'GRANT_APPROVED' });
    expect(rows.find((r) => r.targetSessionId === mine)).toMatchObject({ ownSession: false });
  });

  it('filters and pages with a matching total, and offers only actions that occur', async () => {
    const page = await listOwnAuditLog(me, { action: 'GRANT_APPROVED', limit: 1, offset: 1 });
    expect(page.total).toBe(2);
    expect(page.rows).toHaveLength(1);
    const since = new Date(Date.UTC(2026, 0, 1, 0, 3));
    expect((await listOwnAuditLog(me, { ...all, since })).total).toBe(1);
    expect((await listOwnAuditActions(me)).sort()).toEqual([
      'GRANT_APPROVED',
      'VIEW_SESSION',
      'VIEW_TRANSCRIPT',
    ]);
  });
});
