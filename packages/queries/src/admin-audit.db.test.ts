// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run src/admin-audit.db.test.ts

import { type AuditAction, createClient, type PrismaClient } from '@ai-agents-observability/db';
import { auditUserRef } from '@ai-agents-observability/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureQueries } from './db';
import { listAdminAudit } from './page-queries/admin-ops';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('admin audit log (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `aa-${Math.random().toString(36).slice(2, 10)}`;
  const erased = crypto.randomUUID();
  const gone = crypto.randomUUID();
  let ann = '';
  let client = '';
  let n = 0;

  const write = (
    data: Record<string, unknown> & { action: AuditAction },
    clientId: string | null = null,
  ) =>
    db.auditLog.create({
      data: {
        actorUserId: ann,
        context: { create: { channel: clientId ? 'MCP' : 'WEB', clientId } },
        ts: new Date(Date.UTC(2026, 0, 1, 0, n++)),
        ...data,
      } as never,
    });
  const list = (over: Partial<Parameters<typeof listAdminAudit>[0]> = {}) =>
    listAdminAudit({ actorId: ann, page: 1, pageSize: 50, ...over });

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    ann = (await db.user.create({ data: { displayName: 'Ann', email: `${tag}@x.example` } })).id;
    client = (
      await db.oAuthClient.create({
        data: { clientName: `Desk ${tag}`, redirectUris: ['http://127.0.0.1/cb'] } as never,
      })
    ).id;
    await write({
      action: 'GRANT_APPROVED',
      justification: `Approved access for ${auditUserRef(ann)}`,
      targetUserId: ann,
    });
    await write({
      action: 'GRANT_REVOKED',
      justification: `Ended the access of ${auditUserRef(erased)}`,
    });
    await write({ action: 'MCP_CONSENT_GRANTED', targetUserId: ann }, client);
    await write({ action: 'MCP_STEPUP_DENIED', targetUserId: ann }, client);
    await write({ action: 'MCP_TOKEN_REVOKED', targetUserId: ann }, client);
    // Removed after long disuse: its name is gone.
    await write({ action: 'MCP_TOKEN_REUSE_DETECTED', targetUserId: ann }, gone);
    // The person's own business, not the admin log's.
    await write({ action: 'VIEW_TRANSCRIPT', targetUserId: ann });
    await write({ action: 'PRIVACY_POLICY_CHANGED', targetUserId: ann });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { actorUserId: ann } });
    await db.oAuthClient.deleteMany({ where: { id: client } });
    await db.user.deleteMany({ where: { id: ann } });
    await db.$disconnect();
  });

  it('lists admin changes and client connections with the names behind the ids', async () => {
    const { clients, people, rows, total } = await list();
    expect(total).toBe(6);
    expect(rows.map((r) => [r.action, r.via])).toEqual([
      ['MCP_TOKEN_REUSE_DETECTED', `a removed client (${gone.slice(0, 8)})`],
      ['MCP_TOKEN_REVOKED', `Desk ${tag}`],
      ['MCP_STEPUP_DENIED', `Desk ${tag}`],
      ['MCP_CONSENT_GRANTED', `Desk ${tag}`],
      ['GRANT_REVOKED', null],
      ['GRANT_APPROVED', null],
    ]);
    expect(people.get(ann)).toMatchObject({ displayName: 'Ann' });
    expect(people.has(erased)).toBe(false);
    expect(clients).toContain(`Desk ${tag}`);
  });

  it('filters by group, by action and by client', async () => {
    expect((await list({ action: 'changes' })).total).toBe(2);
    expect((await list({ action: 'connections' })).total).toBe(4);
    expect((await list({ action: 'MCP_TOKEN_REUSE_DETECTED' })).total).toBe(1);
    expect((await list({ client: `Desk ${tag}` })).total).toBe(3);
    expect((await list({ client: 'No such client' })).total).toBe(0);
  });
});
