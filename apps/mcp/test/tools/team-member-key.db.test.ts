// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/tools/team-member-key.db.test.ts
// Members who sign in with a password have no GitHub login. The roster must still name them,
// and hand back a key team_get_member accepts.

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { configureQueries } from '@ai-agents-observability/queries/db';
import { teamGetRoster } from '@ai-agents-observability/schemas';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ToolCtx } from '../../src/tools/registry';
import { findTeamMember } from '../../src/tools/team/access';
import { teamGetRosterTool } from '../../src/tools/team/individual';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('team members without a GitHub login (real Postgres)', () => {
  let db: PrismaClient;
  let teamId = '';
  const tag = Math.random().toString(36).slice(2, 10);
  const ids: Record<'named' | 'unnamed' | 'login' | 'squatter' | 'outsider', string> = {
    login: '',
    named: '',
    outsider: '',
    squatter: '',
    unnamed: '',
  };

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    configureQueries({ databaseUrl: DATABASE_URL as string });
    const team = await db.team.create({
      data: { githubId: BigInt(Date.now()), githubSlug: `key-${tag}`, name: 'Key' },
    });
    teamId = team.id;
    const user = async (data: Record<string, unknown>, member = true) => {
      const u = await db.user.create({ data: data as never });
      if (member) {
        await db.teamMember.create({ data: { roleInTeam: 'MEMBER', teamId, userId: u.id } });
      }
      return u.id;
    };
    ids.named = await user({ displayName: 'Bo Password', email: `bo-${tag}@example.com` });
    ids.unnamed = await user({ email: `plain-${tag}@example.com` });
    ids.login = await user({ displayName: 'Ada', githubLogin: `ada-${tag}` });
    // A login may be spelled like someone else's user id; it must not stand in for them.
    ids.squatter = await user({ githubLogin: ids.named });
    ids.outsider = await user({ email: `out-${tag}@example.com` }, false);
  });

  afterAll(async () => {
    try {
      await db.teamMember.deleteMany({ where: { teamId } });
      await db.team.deleteMany({ where: { id: teamId } });
      await db.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    } catch {
      // disposable database
    }
    await db.$disconnect();
  });

  it('finds a member by user id or by login, and nobody outside the team', async () => {
    expect((await findTeamMember(teamId, ids.unnamed))?.userId).toBe(ids.unnamed);
    expect((await findTeamMember(teamId, `ada-${tag}`))?.userId).toBe(ids.login);
    expect((await findTeamMember(teamId, ids.named))?.userId).toBe(ids.named);
    expect(await findTeamMember(teamId, ids.outsider)).toBeNull();
  });

  it('lists every member with a name a lead can recognise, and output that fits the schema', async () => {
    const ctx = {
      access: { teamId },
      cursor: { encode: async () => 'c' },
      db,
    } as unknown as ToolCtx;
    const out = teamGetRoster.output.parse(
      await teamGetRosterTool.handler(ctx, { limit: 50, team: `key-${tag}` } as never),
    ) as {
      items: { display_name: { value: string } | null; login: unknown; user_id: string }[];
    };
    const by = new Map(out.items.map((i) => [i.user_id, i]));
    expect(by.get(ids.named)).toMatchObject({
      display_name: { value: 'Bo Password' },
      login: null,
    });
    expect(by.get(ids.unnamed)).toMatchObject({
      display_name: { value: `plain-${tag}@example.com` },
      login: null,
    });
    expect(by.get(ids.login)).toMatchObject({ login: { value: `ada-${tag}` } });
  });
});
