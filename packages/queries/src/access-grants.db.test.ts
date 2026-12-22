// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run src/access-grants.db.test.ts

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureQueries } from './db';
import { describeAccessGrants, listAccessGrants } from './page-queries/admin';
import { listActiveSessionShares } from './page-queries/me';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('admin access-grant reads (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `agq-${Math.random().toString(36).slice(2, 10)}`;
  const sessionId = crypto.randomUUID();
  let requester = '';
  let owner = '';
  const base = () => ({ granteeUserId: requester, justification: tag });

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    const mk = async (name: string) =>
      (await db.user.create({ data: { displayName: name, githubLogin: `${tag}-${name}` } })).id;
    requester = await mk('requester');
    owner = await mk('owner');
    // A CI run: a grant can name one, so the lookup must not apply the interactive guard.
    await db.session.create({
      data: {
        lastEventAt: new Date('2026-03-01'),
        runKind: 'CI',
        sessionId,
        startedAt: new Date('2026-03-01'),
        status: 'COMPLETED',
        userId: owner,
      } as never,
    });
  });

  afterAll(async () => {
    await db.accessGrant.deleteMany({ where: { justification: tag } });
    await db.session.deleteMany({ where: { sessionId } });
    await db.user.deleteMany({ where: { id: { in: [requester, owner] } } });
    await db.$disconnect();
  });

  it('names the requester and the owner behind either kind of target, and nobody for a dead one', async () => {
    const make = (data: Record<string, unknown>) =>
      db.accessGrant.create({ data: { ...base(), ...data } as never });
    const single = await make({ scope: 'SINGLE_SESSION', targetSessionId: sessionId });
    const user = await make({ scope: 'USER_SESSIONS', targetUserId: owner });
    const dead = await make({ scope: 'USER_SESSIONS', targetUserId: crypto.randomUUID() });
    const parties = await describeAccessGrants([single, user, dead]);
    for (const g of [single, user]) {
      expect(parties.get(g.id)).toMatchObject({
        owner: { displayName: 'owner' },
        requester: { displayName: 'requester' },
      });
    }
    expect(parties.get(single.id)?.session?.startedAt).toEqual(new Date('2026-03-01'));
    expect(parties.get(dead.id)).toMatchObject({ owner: null, session: null });
  });

  it('shows the owner every live grant that opens a session, on it or on all of theirs', async () => {
    const soon = new Date(Date.now() + 3_600_000);
    const later = new Date(Date.now() + 7_200_000);
    const live = { grantedAt: new Date(), grantedByUserId: requester };
    const make = (data: Record<string, unknown>) =>
      db.accessGrant.create({ data: { ...base(), ...live, ...data } as never });
    const all = { scope: 'USER_SESSIONS', targetUserId: owner };
    const single = await make({
      expiresAt: later,
      scope: 'SINGLE_SESSION',
      targetSessionId: sessionId,
    });
    const userWide = await make({ ...all, expiresAt: soon });
    // None of these opens the session now.
    await make({ ...all, expiresAt: new Date(Date.now() - 1000) });
    await make({ ...all, expiresAt: soon, revokedAt: new Date() });
    await make({ ...all, expiresAt: soon, grantedAt: null });
    await make({ ...all, expiresAt: soon, targetUserId: requester });

    expect(await listActiveSessionShares(sessionId, owner)).toMatchObject([
      { expiresAt: soon, id: userWide.id, scope: 'USER_SESSIONS' },
      { expiresAt: later, id: single.id, scope: 'SINGLE_SESSION' },
    ]);
  });

  it('lists every pending request, past the 100 that decided ones are cut to', async () => {
    const old = new Date('2020-01-01');
    await db.accessGrant.createMany({
      data: [
        ...Array.from({ length: 105 }, () => ({
          ...base(),
          requestedAt: old,
          scope: 'USER_SESSIONS' as const,
          targetUserId: owner,
        })),
        ...Array.from({ length: 105 }, () => ({
          ...base(),
          revokedAt: new Date(),
          scope: 'USER_SESSIONS' as const,
          targetUserId: owner,
        })),
      ],
    });
    const rows = await listAccessGrants();
    expect(rows.filter((g) => g.requestedAt.getTime() === old.getTime())).toHaveLength(105);
    expect(rows.filter((g) => g.grantedAt || g.revokedAt)).toHaveLength(100);
  });
});
