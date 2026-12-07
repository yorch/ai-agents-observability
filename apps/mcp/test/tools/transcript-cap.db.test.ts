// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/tools/transcript-cap.db.test.ts
// The durable transcript-search cap on real Postgres: the per-actor advisory lock makes
// count + insert exact under concurrency.

import { auditInTx, type Channel } from '@ai-agents-observability/access';
import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { enforceTranscriptSearchCap } from '../../src/tools/org/sessions';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('transcript search cap (real Postgres)', () => {
  let db: PrismaClient;
  let actor = '';
  const ch = {
    clientId: 'cap-test',
    jti: 'jti-cap-test',
    kind: 'mcp',
    scopes: new Set(),
  } as unknown as Channel;

  const reserve = (cap: number, requestId: string) =>
    db.$transaction(async (tx) => {
      await enforceTranscriptSearchCap(tx as PrismaClient, actor, new Date(), cap);
      await auditInTx(
        tx as PrismaClient,
        { action: 'VIEW_TRANSCRIPT', actorUserId: actor },
        { ip: null, requestId, toolName: 'org_search_transcripts', userAgent: null },
        ch,
      );
    });

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    const u = await db.user.create({
      data: {
        displayName: 'cap',
        githubLogin: `cap-${Math.random().toString(36).slice(2, 10)}`,
        orgRole: 'ORG_ADMIN',
      },
    });
    actor = u.id;
  });

  afterAll(async () => {
    try {
      await db.auditLog.deleteMany({ where: { actorUserId: actor } });
      await db.user.deleteMany({ where: { id: actor } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  });

  it('serialises concurrent calls: exactly `cap` succeed out of 25', async () => {
    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => reserve(10, crypto.randomUUID())),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect((r.reason as { code?: string }).code).toBe('rate_limited');
      }
    }
  }, 60_000);
});
