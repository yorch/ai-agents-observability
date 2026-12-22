// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run src/sharing.db.test.ts

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureQueries } from './db';
import {
  getGrantForSession,
  getOwnUserGrant,
  getSharingOverview,
  listGrantedSessions,
} from './page-queries/me';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;
const HOUR = 3_600_000;

describe.skipIf(!RUN)('sharing overview (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `sh-${Math.random().toString(36).slice(2, 10)}`;
  const sessions = [crypto.randomUUID(), crypto.randomUUID()] as const;
  const ids = { admin: '', ines: '', owner: '' };
  const grants: Record<string, string> = {};

  const grant = async (name: string, data: Record<string, unknown>) => {
    const g = await db.accessGrant.create({
      data: { justification: tag, scope: 'USER_SESSIONS', ...data } as never,
    });
    grants[name] = g.id;
  };

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    for (const name of ['owner', 'ines', 'admin'] as const) {
      ids[name] = (await db.user.create({ data: { displayName: name } })).id;
    }
    for (const [i, sessionId] of sessions.entries()) {
      await db.session.create({
        data: {
          lastEventAt: new Date('2026-03-01'),
          runKind: i === 0 ? 'INTERACTIVE' : 'CI',
          sessionId,
          startedAt: new Date(`2026-03-0${i + 1}`),
          status: 'COMPLETED',
          userId: ids.owner,
        } as never,
      });
    }
    const approved = (by: string, ms = HOUR) => ({
      expiresAt: new Date(Date.now() + ms),
      grantedAt: new Date(Date.now() - 2 * HOUR),
      grantedByUserId: by,
      granteeUserId: ids.ines,
    });
    const one = { scope: 'SINGLE_SESSION', targetSessionId: sessions[0] };
    await grant('share', { ...approved(ids.owner), ...one });
    await grant('oldShare', { ...approved(ids.owner, -HOUR), ...one });
    await grant('wide', { ...approved(ids.admin), targetUserId: ids.owner });
    await grant('single', { ...approved(ids.admin, -HOUR), ...one });
    await grant('pending', { granteeUserId: ids.ines, targetUserId: ids.owner });
  });

  afterAll(async () => {
    await db.accessGrant.deleteMany({ where: { justification: tag } });
    await db.session.deleteMany({ where: { sessionId: { in: [...sessions] } } });
    await db.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await db.$disconnect();
  });

  const idsOf = (list: { id: string }[]) => list.map((g) => g.id).sort();

  it('tells the owner what they share and who an admin let in, also after it ended', async () => {
    const mine = await getSharingOverview(ids.owner);
    expect(idsOf(mine.sharedByMe)).toEqual([grants.share]);
    expect(idsOf(mine.accessToMyData)).toEqual([grants.single, grants.wide].sort());
    expect(mine.accessToMyData[0]?.parties).toMatchObject({
      approver: { displayName: 'admin' },
      requester: { displayName: 'ines' },
    });
    expect(mine.sharedWithMe).toEqual([]);
    expect(mine.myRequests).toEqual([]);
  });

  it('keeps shares apart from requests, and names nobody in a pending request', async () => {
    const held = await getSharingOverview(ids.ines);
    expect(idsOf(held.sharedWithMe)).toEqual([grants.share]);
    expect(idsOf(held.myRequests)).toEqual([grants.pending, grants.single, grants.wide].sort());
    const parties = new Map(held.myRequests.map((g) => [g.id, g.parties]));
    expect(parties.get(grants.pending as string)?.owner).toBeNull();
    expect(parties.get(grants.wide as string)?.owner).toMatchObject({ displayName: 'owner' });
  });

  it('opens the session list of a person-wide grant to its holder only, while it lasts', async () => {
    const wide = grants.wide as string;
    expect((await getOwnUserGrant(ids.ines, wide))?.parties.owner?.id).toBe(ids.owner);
    expect(await getOwnUserGrant(ids.owner, wide)).toBeNull();
    expect(await getOwnUserGrant(ids.ines, grants.pending as string)).toBeNull();
    expect(await getOwnUserGrant(ids.ines, grants.share as string)).toBeNull();
    // Every session the grant opens, the CI run too.
    const list = await listGrantedSessions(ids.owner, 1);
    expect(list.total).toBe(2);
    expect(list.sessions.map((s) => s.sessionId)).toEqual([sessions[1], sessions[0]]);
  });

  it('says through what a session is open', async () => {
    const target = { ownerUserId: ids.owner, sessionId: sessions[1] };
    expect(await getGrantForSession(ids.ines, target)).toMatchObject({
      id: grants.wide,
      shared: false,
      userWide: true,
    });
    expect(await getGrantForSession(ids.admin, target)).toBeNull();
  });
});
