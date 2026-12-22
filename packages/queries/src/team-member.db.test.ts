// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run src/team-member.db.test.ts

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureQueries } from './db';
import { getMemberForTeam } from './team-queries';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('team member lookup (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `tm-${Math.random().toString(36).slice(2, 10)}`;
  let team = '';
  let otherTeam = '';
  let withLogin = '';
  let noLogin = '';

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    const mkTeam = async (name: string) =>
      (
        await db.team.create({
          data: {
            githubId: BigInt(Math.floor(Math.random() * 1e12)),
            githubSlug: `${tag}/${name}`,
            name,
          },
        })
      ).id;
    team = await mkTeam('a');
    otherTeam = await mkTeam('b');
    withLogin = (await db.user.create({ data: { githubLogin: `${tag}-ann` } })).id;
    noLogin = (
      await db.user.create({
        data: {
          email: `${tag}@x.example`,
          visibilityPolicy: {
            create: { shareMetadataWithTeam: false, shareTranscriptsWithTeam: true },
          },
        },
      })
    ).id;
    for (const userId of [withLogin, noLogin]) {
      await db.teamMember.create({ data: { roleInTeam: 'MEMBER', teamId: team, userId } });
    }
  });

  afterAll(async () => {
    const users = [withLogin, noLogin];
    await db.teamMember.deleteMany({ where: { userId: { in: users } } });
    await db.visibilityPolicy.deleteMany({ where: { userId: { in: users } } });
    await db.team.deleteMany({ where: { id: { in: [team, otherTeam] } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  it('finds a member by GitHub login or by user id, in that team only', async () => {
    expect((await getMemberForTeam(team, `${tag}-ann`))?.userId).toBe(withLogin);
    expect((await getMemberForTeam(team, noLogin))?.email).toBe(`${tag}@x.example`);
    expect(await getMemberForTeam(otherTeam, noLogin)).toBeNull();
    expect(await getMemberForTeam(team, 'nobody')).toBeNull();
  });

  it('hides the transcripts of a member who hides their sessions', async () => {
    expect(await getMemberForTeam(team, noLogin)).toMatchObject({
      canViewStats: false,
      canViewTranscripts: false,
    });
  });
});
