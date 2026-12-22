import { zstdCompressSync } from 'node:zlib';

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { redact } from '@ai-agents-observability/redaction';
import type { Event, PriceTable } from '@ai-agents-observability/schemas';
import { type S3Client, S3ServiceException } from '@aws-sdk/client-s3';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { repairClaudeUsage, runRepairClaudeUsage } from '../src/jobs/repair-claude-usage';
import { stopEventId } from '../src/lib/claude-usage-repair';
import { insertEventsBatch } from '../src/lib/insert-events';
import { upsertSessions } from '../src/lib/upsert-session';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const USER = '00000000-0000-4000-8000-0000000f1001';
const REPO = '00000000-0000-4000-8000-0000000f1002';
const session = (n: number) => `00000000-0000-4000-8000-0000000f2${String(n).padStart(3, '0')}`;

// $1 per million input tokens and nothing else, so a cost is the input count in millionths.
const TABLE: PriceTable = {
  generated_at: '2026-01-01T00:00:00Z',
  prices: {
    'claude-x': {
      cache_read_per_mtok: 0,
      cache_write_per_mtok: 0,
      input_per_mtok: 1,
      output_per_mtok: 0,
    },
  },
  version: 'test',
};
const registry = { forAgentParam: () => TABLE, resolve: () => TABLE };

/** One transcript line. `m` is the message, `tool` the call it issues. */
type Line = { input: number; m: string; tool?: string };

// Two tools of one message, with their results written in between; then a plain message, and
// one whose text comes before its tool. One message is 1000, 2000 and 4000 input tokens.
const LINES: Line[] = [
  { input: 1000, m: 'one' },
  { input: 1000, m: 'one', tool: 'a' },
  { input: 1000, m: 'one', tool: 'b' },
  { input: 2000, m: 'two' },
  { input: 4000, m: 'three' },
  { input: 4000, m: 'three', tool: 'c' },
];

// Both sides of the repair are SQL against a compressed hypertable, so nothing here is mocked
// except the object store.
describe.skipIf(!RUN_DB_TESTS)('repair-claude-usage (against a real Timescale)', () => {
  let db: PrismaClient;
  const objects = new Map<string, Buffer>();
  const s3 = {
    send: async (cmd: { input: { Key: string } }) => {
      const body = objects.get(cmd.input.Key);
      if (!body) {
        throw new S3ServiceException({
          $fault: 'client',
          $metadata: { httpStatusCode: 404 },
          name: 'NoSuchKey',
        });
      }
      return { Body: { transformToByteArray: async () => body } };
    },
  } as unknown as S3Client;

  // Well past the 7-day compression policy, and across midnight: two chunks.
  const start = Date.UTC(2026, 0, 15, 23, 57);
  const lineAt = (i: number) => new Date(start + i * 60_000);
  const lineUuid = (s: string, i: number) =>
    `${s.slice(0, 24)}${s.slice(-4)}${String(i).padStart(8, '0')}`;
  const lineStop = (s: string, i: number) => stopEventId(lineUuid(s, i));

  function event(s: string, extra: Record<string, unknown>): Event {
    return {
      agent_type: 'CLAUDE_CODE',
      client: { claude_code_version: '1', hostname_hash: 'h', os: 'linux' },
      metadata: {},
      redaction_flags: [],
      schema_version: 1,
      session_context: { cwd: '/p', git: null, is_resume: false, mode: 'normal' },
      session_id: s,
      user_id_claim: USER,
      ...extra,
    } as unknown as Event;
  }

  function stopEvent(s: string, i: number, turn: number, tools: string[], line: Line): Event {
    return event(s, {
      event_id: lineStop(s, i),
      event_type: 'Stop',
      llm: {
        cache_creation_tokens: 3,
        cache_read_tokens: 5,
        cost_usd: 0,
        input_tokens: line.input,
        model: 'claude-x',
        output_tokens: 7,
      },
      metadata: { source: 'claude-jsonl', ...(tools.length > 0 ? { tool_use_ids: tools } : {}) },
      ts: lineAt(i).toISOString(),
      turn_number: turn,
    });
  }

  function toolEvent(s: string, i: number, tool: string, parent: string, turn: number): Event {
    return event(s, {
      event_id: stopEventId(`${s}:${tool}`),
      event_type: 'PostToolUse',
      parent_event_id: parent,
      tool: {
        category: 'exec',
        duration_ms: 1,
        exit_status: 0,
        input_bytes: 1,
        input_hash: null,
        mcp_server: null,
        mcp_tool: null,
        name: 'Bash',
        output_bytes: 10,
        skill: null,
        slash_command: null,
        subagent_type: null,
        tool_use_id: tool,
        was_denied: false,
        was_interrupted: false,
      },
      ts: new Date(lineAt(i).getTime() + 1000).toISOString(),
      turn_number: turn,
    });
  }

  /** What the old hook sent: a billed turn per line, tools hanging off their own line. */
  const oldStyle = (s: string, lines: Line[]): Event[] =>
    lines.flatMap((line, i) => [
      stopEvent(s, i, i + 1, line.tool ? [line.tool] : [], line),
      ...(line.tool ? [toolEvent(s, i, line.tool, lineStop(s, i), i + 1)] : []),
    ]);

  /** What the corrected hook sends for lines `from` on. */
  function newStyle(s: string, lines: Line[], from = 0): Event[] {
    const messages = [...new Set(lines.map((l) => l.m))];
    return messages.flatMap((m, index) => {
      const own = lines.flatMap((line, i) => (line.m === m ? [{ i, line }] : []));
      const first = own[0];
      if (!first || first.i < from) {
        return [];
      }
      const tools = own.flatMap(({ line }) => line.tool ?? []);
      return [
        stopEvent(s, first.i, index + 1, tools, first.line),
        ...own.flatMap(({ i, line }) =>
          line.tool ? [toolEvent(s, i, line.tool, lineStop(s, first.i), index + 1)] : [],
        ),
      ];
    });
  }

  /** Stores events exactly as POST /v1/events does, in batches so totals accumulate. */
  async function store(events: Event[]): Promise<void> {
    for (let i = 0; i < events.length; i += 3) {
      const { acceptedEvents } = await insertEventsBatch(
        db,
        events.slice(i, i + 3),
        USER,
        registry,
      );
      await upsertSessions(db, acceptedEvents, USER, new Map(), registry);
    }
  }

  /** Archives the transcript the way ingest does: redacted, then compressed. */
  async function archive(s: string, lines: Line[]): Promise<void> {
    const jsonl = lines.flatMap((line, i) => [
      JSON.stringify({
        message: {
          content: line.tool
            ? [{ id: line.tool, input: {}, name: 'Bash', type: 'tool_use' }]
            : [{ text: 'SECRET_KEY=abcdefgh12345678', type: 'text' }],
          id: `msg_${line.m}`,
          model: 'claude-x',
          role: 'assistant',
          usage: {
            cache_creation_input_tokens: 3,
            cache_read_input_tokens: 5,
            input_tokens: line.input,
            output_tokens: 7,
          },
        },
        timestamp: lineAt(i).toISOString(),
        type: 'assistant',
        uuid: lineUuid(s, i),
      }),
      JSON.stringify({ message: { content: 'result' }, type: 'user', uuid: `u${i}` }),
    ]);
    const key = `transcripts/${s}`;
    objects.set(key, zstdCompressSync(Buffer.from(jsonl.map((l) => redact(l).text).join('\n'))));
    await db.session.update({ data: { transcriptS3Key: key }, where: { sessionId: s } });
  }

  const compress = () =>
    db.$queryRaw`
      SELECT compress_chunk(c, if_not_compressed => true)::text
      FROM show_chunks('events', older_than => INTERVAL '7 days') c`;

  const rows = (s: string) =>
    db.$queryRaw<Record<string, unknown>[]>`
      SELECT event_id::text, ts, event_type, turn_number, parent_event_id::text, tool_use_id,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        cost_usd::text, attributed_cost_usd::text, downstream_cost_usd::text, model, metadata
      FROM events WHERE session_id = ${s}::uuid ORDER BY ts, event_id`;
  const row = (s: string) => db.session.findUniqueOrThrow({ where: { sessionId: s } });
  const withoutAttribution = (list: Record<string, unknown>[]) =>
    list.map(({ attributed_cost_usd: _a, downstream_cost_usd: _d, ...rest }) => rest);

  const errors: unknown[] = [];
  const logger = {
    error: (...args: unknown[]) => errors.push(args),
    info: () => {},
    warn: () => {},
  } as never;
  const run = (apply: boolean) => repairClaudeUsage(db, s3, 'b', registry, { apply, logger });

  async function clean(): Promise<void> {
    objects.clear();
    errors.length = 0;
    await db.$executeRaw`DROP TRIGGER IF EXISTS repair_test_fail ON sessions`;
    await db.$executeRaw`DELETE FROM events WHERE user_id = ${USER}::uuid`;
    await db.pRRollup.deleteMany({ where: { repoId: REPO } });
    await db.sessionPRLink.deleteMany({ where: { repoId: REPO } });
    await db.session.deleteMany({ where: { userId: USER } });
    await db.pullRequest.deleteMany({ where: { repoId: REPO } });
    await db.repo.deleteMany({ where: { id: REPO } });
    await db.user.deleteMany({ where: { id: USER } });
    await db.jobRun.deleteMany({ where: { jobName: { startsWith: 'repair-claude-usage' } } });
  }

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });
  beforeEach(async () => {
    await clean();
    await db.user.create({ data: { githubLogin: 'repair-claude-usage', id: USER } });
  });
  afterAll(async () => {
    await clean();
    await db.$executeRaw`DROP FUNCTION IF EXISTS repair_test_fail()`;
    await db.$disconnect();
  });

  it('reports without writing, then leaves what the corrected hook would have sent', async () => {
    const [S, TRUTH] = [session(1), session(2)];
    await store(oldStyle(S, LINES));
    await archive(S, LINES);
    await compress();
    expect(Number((await row(S)).totalInputTokens)).toBe(13_000);

    const before = await rows(S);
    const dry = await run(false);
    expect(dry).toMatchObject({ alreadyRight: 0, failed: 0, repairable: 1, scanned: 1 });
    expect(dry.before).toMatchObject({ costUsd: 0.013, input_tokens: 13_000, output_tokens: 42 });
    expect(dry.after).toMatchObject({ costUsd: 0.007, input_tokens: 7000, output_tokens: 21 });
    expect(await rows(S)).toEqual(before);

    expect(await run(true)).toEqual(dry);
    expect(errors).toEqual([]);
    const after = await rows(S);

    // The same session, sent by the corrected hook, with the ids mapped across.
    await store(newStyle(TRUTH, LINES));
    const ids = new Map(LINES.map((_, i) => [lineStop(TRUTH, i), lineStop(S, i)]));
    for (const tool of ['a', 'b', 'c']) {
      ids.set(stopEventId(`${TRUTH}:${tool}`), stopEventId(`${S}:${tool}`));
    }
    const truth = (await rows(TRUTH)).map((r) => ({
      ...r,
      event_id: ids.get(r.event_id as string),
      parent_event_id: ids.get(r.parent_event_id as string) ?? null,
    }));
    expect(withoutAttribution(after)).toEqual(withoutAttribution(truth));

    const [repaired, sent] = [await row(S), await row(TRUTH)];
    for (const key of [
      'totalInputTokens',
      'totalOutputTokens',
      'totalCacheRead',
      'totalCacheCreation',
      'totalCostUsd',
      'toolCallCount',
    ] as const) {
      expect(Number(repaired[key]), key).toBe(Number(sent[key]));
    }

    // Turn one (0.001) is split over its two tools; turn two's input feeds both equally.
    const tools = after.filter((r) => r.event_type === 'PostToolUse');
    expect(tools.map((r) => [r.tool_use_id, r.attributed_cost_usd, r.downstream_cost_usd])).toEqual(
      [
        ['a', '0.000500', '0.001000'],
        ['b', '0.000500', '0.001000'],
        ['c', '0.004000', null],
      ],
    );
  });

  it('is a no-op the second time, keeps chunks compressed and refreshes the aggregates', async () => {
    const S = session(1);
    await store(oldStyle(S, LINES));
    await archive(S, LINES);
    await compress();
    await db.$executeRawUnsafe(
      `CALL refresh_continuous_aggregate('daily_cost_by_user', NULL, '2026-02-01')`,
    );
    const daily = () =>
      db.$queryRaw<{ tokens: number }[]>`
        SELECT SUM(total_input_tokens)::int AS tokens FROM daily_cost_by_user
        WHERE user_id = ${USER}::uuid`;
    expect(await daily()).toEqual([{ tokens: 13_000 }]);

    await run(true);
    expect(await daily()).toEqual([{ tokens: 7000 }]);
    const chunks = await db.$queryRaw<{ chunk: string; is_compressed: boolean }[]>`
      SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk, is_compressed
      FROM timescaledb_information.chunks
      WHERE hypertable_name = 'events' AND range_start >= '2026-01-15' AND range_end <= '2026-01-17'`;
    expect(chunks.map((c) => c.is_compressed)).toEqual([true, true]);
    for (const { chunk } of chunks) {
      // ONLY reads the uncompressed part: everything must be folded back.
      expect(await db.$queryRawUnsafe(`SELECT 1 AS n FROM ONLY ${chunk}`)).toEqual([]);
    }

    const [events, stored] = [await rows(S), await row(S)];
    const again = await run(true);
    expect(again).toMatchObject({ alreadyRight: 1, repairable: 0 });
    expect(again.before).toEqual(again.after);
    expect(await rows(S)).toEqual(events);
    expect(await row(S)).toEqual(stored);
  });

  it('repairs a session the corrected hook continued', async () => {
    const S = session(1);
    const lines: Line[] = [
      ...LINES,
      { input: 8000, m: 'four' },
      { input: 8000, m: 'four', tool: 'd' },
      { input: 16_000, m: 'five' },
    ];
    await store([...oldStyle(S, LINES), ...newStyle(S, lines, LINES.length)]);
    await archive(S, lines);
    await run(true);
    expect(errors).toEqual([]);
    const stops = (await rows(S)).filter((r) => r.event_type === 'Stop');
    expect(stops.map((r) => [r.event_id, r.turn_number, r.input_tokens])).toEqual([
      [lineStop(S, 0), 1, 1000],
      [lineStop(S, 3), 2, 2000],
      [lineStop(S, 4), 3, 4000],
      [lineStop(S, 6), 4, 8000],
      [lineStop(S, 8), 5, 16_000],
    ]);
    expect(Number((await row(S)).totalInputTokens)).toBe(31_000);
  });

  it("restores the main agent's model when a subagent's turn had set it", async () => {
    const S = session(1);
    const sub = stopEvent(S, 0, 1, [], { input: 500, m: 'sub' });
    await store([
      {
        ...sub,
        event_id: stopEventId('subagent'),
        llm: { ...sub.llm, model: 'claude-small' },
        metadata: { agent_id: 'x', source: 'claude-jsonl' },
        ts: new Date(start - 60_000).toISOString(),
        turn_number: undefined,
      } as Event,
      ...oldStyle(S, LINES),
    ]);
    await archive(S, LINES);
    // Ingest used to keep whichever model came first; sessions stored then still say so.
    await db.session.update({
      data: { primaryModel: 'claude-small' },
      where: { sessionId: S },
    });
    await run(true);
    expect(errors).toEqual([]);
    const repaired = await row(S);
    expect(repaired.primaryModel).toBe('claude-x');
    // The subagent's own usage still counts.
    expect(Number(repaired.totalInputTokens)).toBe(7500);
  });

  it('repairs a session larger than one write batch', async () => {
    const S = session(1);
    const lines = Array.from({ length: 1800 }, (_, i) => ({
      input: 10,
      m: `m${Math.floor(i / 3)}`,
    }));
    await store(oldStyle(S, lines));
    await archive(S, lines);
    await compress();
    expect(await run(true)).toMatchObject({ failed: 0, repairable: 1 });
    expect(Number((await row(S)).totalInputTokens)).toBe(6000);
    expect((await rows(S)).map((r) => r.turn_number)).toEqual(
      Array.from({ length: 600 }, (_, i) => i + 1),
    );
  }, 60_000);

  it("moves a message to its first line's id when that row never arrived", async () => {
    const S = session(1);
    const missing = lineStop(S, 0);
    await store(oldStyle(S, LINES).filter((e) => e.event_id !== missing));
    await archive(S, LINES);
    await compress();
    await run(true);
    expect(errors).toEqual([]);
    const all = await rows(S);
    expect(all.filter((r) => r.event_type === 'Stop').map((r) => r.event_id)).toEqual([
      missing,
      lineStop(S, 3),
      lineStop(S, 4),
    ]);
    expect(all[0]).toMatchObject({
      input_tokens: 1000,
      metadata: { source: 'claude-jsonl', tool_use_ids: ['a', 'b'] },
      ts: lineAt(0),
      turn_number: 1,
    });
    expect(all.filter((r) => r.parent_event_id === missing)).toHaveLength(2);
    // A later import by the corrected hook finds every row in place and adds nothing.
    await store(newStyle(S, LINES));
    expect(Number((await row(S)).totalInputTokens)).toBe(7000);
  });

  it('leaves alone what it cannot prove or has no business changing', async () => {
    const [NONE, GONE, DAMAGED, CURRENT, CODEX, OTHER] = [3, 4, 5, 6, 7, 8].map(session) as [
      string,
      string,
      string,
      string,
      string,
      string,
    ];
    for (const s of [NONE, GONE, DAMAGED, OTHER]) {
      await store(oldStyle(s, LINES));
    }
    await store(newStyle(CURRENT, LINES));
    await archive(CURRENT, LINES);
    await store(oldStyle(CODEX, LINES).map((e) => ({ ...e, agent_type: 'CODEX' }) as Event));
    await archive(CODEX, LINES);
    // A transcript that is not this session's.
    await archive(OTHER, LINES);
    objects.set(`transcripts/${OTHER}`, objects.get(`transcripts/${CODEX}`) as Buffer);
    for (const s of [GONE, DAMAGED]) {
      await db.session.update({ data: { transcriptS3Key: s }, where: { sessionId: s } });
    }
    objects.set(DAMAGED, Buffer.from('not compressed'));
    // Drift this job did not cause and must not absorb.
    await db.session.update({ data: { totalCostUsd: 42 }, where: { sessionId: CURRENT } });

    const all = [NONE, GONE, DAMAGED, CURRENT, CODEX, OTHER];
    const snapshot = async () => [
      await Promise.all(all.map(rows)),
      await Promise.all(all.map(row)),
    ];
    const before = await snapshot();
    expect(await run(true)).toMatchObject({
      alreadyRight: 1,
      failed: 0,
      noTranscript: 1,
      repairable: 0,
      scanned: 5,
      unusableTranscript: 3,
    });
    expect(await snapshot()).toEqual(before);
  });

  it('rolls a failed session back whole, repairs the others, and finishes on the next run', async () => {
    const [BAD, GOOD] = [session(1), session(2)];
    for (const s of [BAD, GOOD]) {
      await store(oldStyle(s, LINES));
      await archive(s, LINES);
    }
    await compress();
    // Fails at the session totals, after every event of the session was rewritten.
    await db.$executeRawUnsafe(`
      CREATE OR REPLACE FUNCTION repair_test_fail() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'boom'; END $$`);
    await db.$executeRawUnsafe(`
      CREATE TRIGGER repair_test_fail BEFORE UPDATE ON sessions
      FOR EACH ROW WHEN (NEW.session_id = '${BAD}') EXECUTE FUNCTION repair_test_fail()`);
    const before = await rows(BAD);

    await runRepairClaudeUsage(db, s3, 'b', registry, { apply: true, logger });
    expect(await rows(BAD)).toEqual(before);
    expect(Number((await row(BAD)).totalInputTokens)).toBe(13_000);
    expect(Number((await row(GOOD)).totalInputTokens)).toBe(7000);
    const jobs = () =>
      db.jobRun.findMany({
        orderBy: { id: 'asc' },
        where: { jobName: 'repair-claude-usage-apply' },
      });
    expect((await jobs()).map((j) => j.status)).toEqual(['error']);

    await db.$executeRaw`DROP TRIGGER repair_test_fail ON sessions`;
    await runRepairClaudeUsage(db, s3, 'b', registry, { apply: true, logger });
    expect(Number((await row(BAD)).totalInputTokens)).toBe(7000);
    expect((await jobs()).map((j) => j.status)).toEqual(['error', 'success']);
    expect((await jobs())[1]?.errorText).toContain('Repaired 1. Total cost went from $');
  });

  it('moves the PR rollup with the session', async () => {
    const S = session(1);
    await store(oldStyle(S, LINES));
    await archive(S, LINES);
    await db.repo.create({ data: { githubName: 'repair', githubOwner: 'test', id: REPO } });
    for (const prNumber of [1, 2]) {
      await db.pullRequest.create({
        data: {
          authorGithubLogin: 'x',
          githubId: 990_000 + prNumber,
          prNumber,
          repoId: REPO,
          state: 'OPEN',
        },
      });
      await db.sessionPRLink.create({
        data: { linkSource: 'MANUAL', prNumber, repoId: REPO, sessionId: S },
      });
    }
    // Only one is merged; the other must not gain a rollup from a repair.
    await db.pRRollup.create({ data: { prNumber: 1, repoId: REPO, totalCostUsd: 0.013 } });
    await run(true);
    expect(errors).toEqual([]);
    const rollups = await db.pRRollup.findMany({ where: { repoId: REPO } });
    expect(rollups.map((r) => [r.prNumber, Number(r.totalCostUsd)])).toEqual([[1, 0.007]]);
  });
});
