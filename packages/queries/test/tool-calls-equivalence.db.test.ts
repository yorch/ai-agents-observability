import {
  createClient,
  Prisma,
  type PrismaClient,
  skillInvocationsSql,
  toolCallsSql,
} from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const DAY_MS = 86_400_000;

/** mulberry32: the same rows on every run, so a failure can be reproduced. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * The definition stated plainly, as it was before it was made faster: sort on the call id itself.
 * `event_id` is added as a last tie-break, because two rows that tie on everything else were
 * returned in no particular order.
 */
function reference(rows: Prisma.Sql, where: Prisma.Sql, source: string): Prisma.Sql {
  return Prisma.sql`(
    SELECT DISTINCT ON (session_id, COALESCE(tool_use_id, event_id::text)) *
    FROM ${Prisma.raw(source)}
    WHERE ${rows}
      AND (event_type <> 'PreToolUse' OR tool_use_id IS NOT NULL)
      AND (${where})
    ORDER BY session_id, COALESCE(tool_use_id, event_id::text),
             (event_type = 'PostToolUse') DESC,
             (tool_exit_status IS NOT NULL) DESC,
             (attributed_cost_usd IS NOT NULL) DESC,
             ts, event_id
  )`;
}

const TOOL_ROWS = Prisma.sql`event_type IN ('PreToolUse', 'PostToolUse') AND tool_name IS NOT NULL`;
const SKILL_ROWS = Prisma.sql`(skill_name IS NOT NULL OR slash_command IS NOT NULL)`;

describe.skipIf(!RUN_DB_TESTS)('the fast definition of a tool call (real Postgres)', () => {
  let prisma: PrismaClient;
  const USER = crypto.randomUUID();
  const sessions = Array.from({ length: 6 }, () => crypto.randomUUID());
  // Whole days back, so the rows of one call can straddle a day (and so a chunk) boundary.
  const start = new Date(Math.floor(Date.now() / DAY_MS) * DAY_MS - 12 * DAY_MS);
  const mine = Prisma.sql`user_id = ${USER}::uuid`;

  beforeAll(async () => {
    prisma = createClient(DATABASE_URL as string);
    const next = random(20_261_222);
    const chance = (p: number) => next() < p;
    const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)] as T;
    const rows: Prisma.Sql[] = [];
    for (let call = 0; call < 1500; call++) {
      const session = pick(sessions);
      // A small pool, so ids repeat within a session and across sessions.
      const useId = chance(0.15) ? null : `toolu_${Math.floor(next() * 900)}`;
      const ts = start.getTime() + Math.floor(next() * 10 * DAY_MS);
      const runKind = chance(0.1) ? 'CI' : 'INTERACTIVE';
      const skill = chance(0.3) ? pick(['review', 'deploy']) : null;
      const server = chance(0.3) ? pick(['github', 'jira']) : null;
      const types = pick([
        ['PreToolUse', 'PostToolUse'],
        ['PreToolUse', 'PostToolUse'],
        ['PreToolUse', 'PostToolUse', 'PostToolUse'],
        ['PreToolUse', 'PreToolUse'],
        ['PreToolUse'],
        ['PostToolUse'],
        ['UserPromptSubmit'],
        ['UserPromptSubmit', 'PreToolUse'],
      ]);
      for (const type of types) {
        // Some rows of one call share a timestamp, some are most of a day apart.
        const at = new Date(ts + pick([0, 0, 2000, 60_000, DAY_MS - 1000]));
        rows.push(Prisma.sql`(
          gen_random_uuid(), ${session}::uuid, ${USER}::uuid, ${at}, ${pick(['CLAUDE_CODE', 'CODEX'])},
          ${type}, ${type === 'UserPromptSubmit' || chance(0.03) ? null : pick(['Bash', 'Read'])},
          ${useId}, ${type === 'PostToolUse' && chance(0.7) ? pick([0, 1]) : null}::int,
          ${chance(0.4) ? 0.01 : null}::numeric, ${server}, ${skill},
          ${type === 'UserPromptSubmit' ? pick(['plan', null]) : null}, ${runKind})`);
      }
    }
    for (let i = 0; i < rows.length; i += 500) {
      await prisma.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, agent_type, event_type, tool_name,
          tool_use_id, tool_exit_status, attributed_cost_usd, mcp_server, skill_name,
          slash_command, run_kind)
        VALUES ${Prisma.join(rows.slice(i, i + 500))}`;
    }
  }, 60_000);

  afterAll(async () => {
    await prisma.$executeRaw`DELETE FROM events WHERE user_id = ${USER}::uuid`;
    await prisma.$disconnect();
  });

  async function same(fast: Prisma.Sql, plain: Prisma.Sql): Promise<void> {
    const columns = Prisma.raw(`c.event_id, c.session_id, c.ts, c.event_type, c.tool_name,
      c.tool_exit_status, c.attributed_cost_usd, c.mcp_server, c.skill_name, c.slash_command`);
    const read = (from: Prisma.Sql) =>
      prisma.$queryRaw<Record<string, unknown>[]>(
        Prisma.sql`SELECT ${columns} FROM ${from} c ORDER BY c.event_id, c.ts`,
      );
    const expected = await read(plain);
    expect(expected.length).toBeGreaterThan(20);
    expect(await read(fast)).toEqual(expected);
  }

  const mid = new Date(start.getTime() + 4 * DAY_MS + 7 * 3_600_000);
  const end = new Date(start.getTime() + 7 * DAY_MS + 5 * 3_600_000);
  const filters: [string, Prisma.Sql][] = [
    ['everything', mine],
    // Calls whose rows fall on both sides of either edge.
    ['a window', Prisma.sql`${mine} AND ts >= ${mid} AND ts < ${end}`],
    ['one MCP server', Prisma.sql`${mine} AND mcp_server = 'github'`],
    // `OR` in the caller's filter must stay inside its own parentheses.
    ['an OR', Prisma.sql`${mine} AND ts < ${mid} OR ${mine} AND mcp_server = 'jira'`],
    ['one session', Prisma.sql`session_id = ${sessions[0]}::uuid AND ${mine}`],
  ];

  it.each(filters)('returns the same rows for %s', async (_name, where) => {
    for (const allRuns of [false, true]) {
      const source = allRuns ? 'events' : 'interactive_events';
      await same(toolCallsSql(where, { allRuns }), reference(TOOL_ROWS, where, source));
      await same(skillInvocationsSql(where, { allRuns }), reference(SKILL_ROWS, where, source));
    }
  });
});
