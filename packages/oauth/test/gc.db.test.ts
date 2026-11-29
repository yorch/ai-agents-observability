// NEVER run this against a production (or any shared) database: it creates and DELETES
// rows by broad predicates (the GC pass deletes idle clients and their tokens). CI's throwaway timescale service container is the only
// intended target.
// DB-gated GC test against REAL Postgres (docs/mcp/REVIEW-db.md B1, M3).
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/gc.db.test.ts
//
// Before the fix, GC ran every step in one 5 s transaction with no client_id indexes
// and a NOT IN (<every live family id>) list: a few thousand idle clients over a few
// hundred thousand token rows took over a minute and then failed forever. This builds a
// large-enough data set with set-based SQL and asserts a full pass finishes within a
// small budget, deletes what it should, keeps what it should, and leaves no lock behind.

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GC_BATCH_SIZE, gcTokensBatch, runGcWithLock } from '../src/gc';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const DAY = 86_400_000;
const IDLE_CLIENTS = 3_000;
const LIVE_FAMILIES = 35_000; // more than Prisma's bind-parameter limit (32 767)
const DEAD_FAMILIES = 20_000;

describe.skipIf(!RUN_DB_TESTS)('oauth GC at scale (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `gc-${Math.random().toString(36).slice(2, 10)}`;
  let userId: string;
  let busyClientId: string;
  let inFlightClientId: string;

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    userId = (await db.user.create({ data: { displayName: tag, githubLogin: tag } })).id;
    const old = new Date(Date.now() - 20 * DAY);
    // Idle junk clients (old, never used).
    await db.$executeRawUnsafe(
      `INSERT INTO oauth_clients (id, client_name, redirect_uris, grant_types, created_at)
       SELECT gen_random_uuid(), '${tag}-idle', ARRAY['https://a.example/cb'], ARRAY['authorization_code'], $1
         FROM generate_series(1, ${IDLE_CLIENTS})`,
      old,
    );
    busyClientId = (
      await db.oAuthClient.create({
        data: { clientName: `${tag}-busy`, createdAt: old, grantTypes: [], redirectUris: [] },
      })
    ).id;
    inFlightClientId = (
      await db.oAuthClient.create({
        data: { clientName: `${tag}-inflight`, createdAt: old, grantTypes: [], redirectUris: [] },
      })
    ).id;
    // An authorization request still in flight for the otherwise-idle client (M3).
    await db.oAuthAuthorizationRequest.create({
      data: {
        clientId: inFlightClientId,
        codeChallenge: 'c',
        consentNonce: 'n',
        expiresAt: new Date(Date.now() + 600_000),
        id: 'r'.repeat(43),
        redirectUri: 'https://a.example/cb',
        resource: 'https://mcp.example/mcp',
        scope: 'me:read',
      },
    });
    // Live families: one live row plus one long-dead row each. Rows are independent now
    // (the deadline lives on every row), so the long-dead row goes too.
    await db.$executeRawUnsafe(`
      WITH f AS (SELECT gen_random_uuid() AS id FROM generate_series(1, ${LIVE_FAMILIES}))
      INSERT INTO oauth_tokens (id, kind, family_id, user_id, client_id, scope, audience, issued_at, expires_at, absolute_expires_at)
      SELECT gen_random_uuid(), 'ACCESS', f.id, '${userId}', '${busyClientId}', 'me:read', 'aud', now() - interval '60 days', e.exp, now() + interval '30 days'
        FROM f, LATERAL (VALUES (now() + interval '1 day'), (now() - interval '40 days')) AS e(exp)`);
    // Dead families: 3 rows each, all expired > 7 days ago.
    await db.$executeRawUnsafe(`
      WITH f AS (SELECT gen_random_uuid() AS id FROM generate_series(1, ${DEAD_FAMILIES}))
      INSERT INTO oauth_tokens (id, kind, family_id, user_id, client_id, scope, audience, issued_at, expires_at, absolute_expires_at)
      SELECT gen_random_uuid(), 'ACCESS', f.id, '${userId}', '${busyClientId}', 'me:read', 'aud', now() - interval '60 days', now() - interval '30 days' - n * interval '1 day', now() - interval '29 days'
        FROM f, generate_series(1, 3) AS n`);
    await db.$executeRawUnsafe('ANALYZE oauth_tokens');
  }, 120_000);

  afterAll(async () => {
    try {
      await db.oAuthClient.deleteMany({ where: { clientName: { startsWith: tag } } });
      await db.user.deleteMany({ where: { id: userId } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  }, 60_000);

  it('a full pass completes quickly, deletes dead rows and idle clients, and keeps the rest', async () => {
    const liveRowsBefore = await db.oAuthToken.count({
      where: { expiresAt: { gt: new Date() }, userId },
    });
    const started = Date.now();
    const result = await runGcWithLock(db, new Date());
    const took = Date.now() - started;

    expect(result).not.toBeNull();
    expect(took).toBeLessThan(30_000);
    expect(result?.tokens).toBe(DEAD_FAMILIES * 3 + LIVE_FAMILIES);
    expect(result?.clients).toBeGreaterThanOrEqual(IDLE_CLIENTS);
    expect(GC_BATCH_SIZE).toBeLessThan(IDLE_CLIENTS); // the client step needed several batches

    // Live families keep their live rows.
    expect(await db.oAuthToken.count({ where: { userId } })).toBe(LIVE_FAMILIES);
    expect(await db.oAuthToken.count({ where: { expiresAt: { gt: new Date() }, userId } })).toBe(
      liveRowsBefore,
    );
    // The client with tokens survives, and so does the one with an in-flight request (M3).
    expect(await db.oAuthClient.count({ where: { id: busyClientId } })).toBe(1);
    expect(await db.oAuthClient.count({ where: { id: inFlightClientId } })).toBe(1);
    expect(
      await db.oAuthAuthorizationRequest.count({ where: { clientId: inFlightClientId } }),
    ).toBe(1);
    expect(await db.oAuthClient.count({ where: { clientName: `${tag}-idle` } })).toBe(0);
  }, 120_000);

  it('releases the advisory lock after every batch (no leak across pooled connections)', async () => {
    const held = await db.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM pg_locks
       WHERE locktype = 'advisory' AND granted
         AND objid = hashtext('job:mcp-oauth-gc')::oid::int`;
    expect(held[0]?.n ?? 0).toBe(0);
    // A concurrent holder makes the pass a no-op returning null.
    const blocker = await db.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('job:mcp-oauth-gc'))`;
        const other = createClient(DATABASE_URL as string);
        try {
          return await runGcWithLock(other, new Date());
        } finally {
          await other.$disconnect();
        }
      },
      { timeout: 30_000 },
    );
    expect(blocker).toBeNull();
  }, 60_000);

  // REVIEW-final N1: a batch must cost O(rows deleted), not O(rows retained). A million
  // live and recently-expired rows must not slow a batch that deletes a few thousand.
  it('N1: a token GC batch stays fast with a million retained rows and uses the expiry index', async () => {
    const RETAINED = 1_000_000;
    const DOOMED = 5_000;
    await db.$executeRawUnsafe(`
      INSERT INTO oauth_tokens (id, kind, family_id, user_id, client_id, scope, audience, issued_at, expires_at, absolute_expires_at)
      SELECT gen_random_uuid(), 'ACCESS', gen_random_uuid(), '${userId}', '${busyClientId}', 'me:read', 'aud', now() - interval '60 days',
             CASE WHEN n % 2 = 0 THEN now() + interval '1 day' ELSE now() - interval '3 days' END, now() + interval '30 days'
        FROM generate_series(1, ${RETAINED}) AS n`);
    await db.$executeRawUnsafe(`
      INSERT INTO oauth_tokens (id, kind, family_id, user_id, client_id, scope, audience, issued_at, expires_at, absolute_expires_at)
      SELECT gen_random_uuid(), 'ACCESS', gen_random_uuid(), '${userId}', '${busyClientId}', 'me:read', 'aud', now() - interval '60 days',
             now() - interval '20 days', now() - interval '19 days'
        FROM generate_series(1, ${DOOMED})`);
    await db.$executeRawUnsafe('ANALYZE oauth_tokens');
    const plan = await db.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      `EXPLAIN SELECT id FROM oauth_tokens WHERE expires_at < now() - interval '7 days' ORDER BY expires_at LIMIT 1000`,
    );
    expect(plan.map((p) => p['QUERY PLAN']).join('\n')).toMatch(
      /Index.*oauth_tokens_expires_at_idx/,
    );
    const t0 = Date.now();
    const deleted = await gcTokensBatch(db, new Date(), 1000);
    const took = Date.now() - t0;
    expect(deleted).toBe(1000);
    expect(took).toBeLessThan(1_000);
    let total = deleted;
    for (;;) {
      const n = await gcTokensBatch(db, new Date(), 1000);
      total += n;
      if (n < 1000) {
        break;
      }
    }
    // Only the doomed set is gone; every retained row (live, or expired < 7 days) stays.
    expect(total).toBe(DOOMED);
    expect(await db.oAuthToken.count({ where: { userId } })).toBe(LIVE_FAMILIES + RETAINED);
  }, 300_000);
});
