import { randomUUID } from 'node:crypto';
import { gzipSync } from 'node:zlib';

import { hashToken } from '@ai-agents-observability/auth';
import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { getHighErrorRate } from '@ai-agents-observability/queries/error-rate';
import type { Hono } from 'hono';
import type { Logger } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../src/app';
import { runBackfillSessionEnds } from '../src/jobs/backfill-session-ends';
import { runComputeEffectiveness } from '../src/jobs/compute-effectiveness';
import { closeInterruptedRuns } from '../src/jobs/scheduler';
import { scopedSessionId } from '../src/lib/session-scope';
import type { AppEnv } from '../src/types';
import { makeMemoryS3, makeTestConfig, makeTestDeps } from './helpers';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// What POST /v1/events leaves in the database is decided by SQL (the session upsert, the
// ownership lookup, what Postgres refuses to store), so a mocked client proves none of it.
// Same gate as the other *.db.test.ts files.
describe.skipIf(!RUN_DB_TESTS)('ingest request path (against a real Timescale)', () => {
  let db: PrismaClient;
  let app: Hono<AppEnv>;

  const ALICE = '00000000-0000-4000-8000-0000000c0001';
  const BOB = '00000000-0000-4000-8000-0000000c0002';
  const USERS = [ALICE, BOB];
  const token = (userId: string) => `cct_test_${userId}`;

  let sid: string;
  const errors: unknown[] = [];
  const logger = {
    debug: () => {},
    error: (...args: unknown[]) => errors.push(args),
    info: () => {},
    warn: () => {},
  } as unknown as Logger;

  type Overrides = { event_type?: string; ts?: Date | string } & Record<string, unknown>;

  function event(overrides: Overrides = {}): Record<string, unknown> {
    const { ts = new Date(), ...rest } = overrides;
    return {
      agent_type: 'CLAUDE_CODE',
      client: { claude_code_version: '1', hostname_hash: 'h', os: 'linux' },
      event_id: `01906a44-0000-7000-8000-${randomUUID().slice(24)}`,
      event_type: 'UserPromptSubmit',
      metadata: {},
      redaction_flags: [],
      schema_version: 1,
      session_context: { cwd: '/p', git: null, is_resume: false, mode: 'normal' },
      session_id: sid,
      ts: typeof ts === 'string' ? ts : ts.toISOString(),
      user_id_claim: ALICE,
      ...rest,
    };
  }

  async function post(userId: string, events: Record<string, unknown>[]) {
    const res = await app.request('/v1/events', {
      body: JSON.stringify({
        events,
        session_context: { cwd: '/p', git: null, is_resume: false, mode: 'normal' },
      }),
      headers: { Authorization: `Bearer ${token(userId)}`, 'Content-Type': 'application/json' },
      method: 'POST',
    });
    return { body: (await res.json()) as Record<string, number>, status: res.status };
  }

  const upload = (userId: string, sessionId: string) =>
    app.request(`/v1/transcripts/${sessionId}`, {
      body: new Uint8Array(gzipSync('{"a":1}\n')),
      headers: { Authorization: `Bearer ${token(userId)}`, 'Content-Type': 'application/gzip' },
      method: 'POST',
    });

  const row = (sessionId: string) => db.session.findUnique({ where: { sessionId } });

  async function clean(): Promise<void> {
    await db.$executeRaw`DELETE FROM events WHERE user_id = ANY(${USERS}::uuid[])`;
    await db.$executeRaw`
      DELETE FROM scores WHERE subject_id IN (
        SELECT session_id::text FROM sessions WHERE user_id = ANY(${USERS}::uuid[]))`;
    await db.session.deleteMany({ where: { userId: { in: USERS } } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.jobRun.deleteMany();
  }

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });

  beforeEach(async () => {
    errors.length = 0;
    await clean();
    sid = randomUUID();
    for (const id of USERS) {
      await db.user.create({ data: { githubLogin: `rp-${id}`, id } });
      await db.authToken.create({
        data: { kind: 'HOOK', tokenHash: hashToken(token(id)), userId: id },
      });
    }
    app = createApp(makeTestConfig(), {
      ...makeTestDeps(),
      db,
      logger,
      s3: { bucket: 'transcripts', client: makeMemoryS3().client },
    });
  });

  afterAll(async () => {
    await clean();
    await db.$disconnect();
  });

  it('adds to the session exactly the events it stored', async () => {
    const llm = {
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
      input_tokens: 1000,
      model: 'claude-sonnet-4-6',
      output_tokens: 0,
    };
    const turn = event({ event_type: 'Stop', llm });
    const { body } = await post(ALICE, [turn, turn]);
    expect(body).toMatchObject({ accepted: 1, deduped: 1 });
    expect(Number((await row(sid))?.totalInputTokens)).toBe(1000);

    const later = { ...turn, ts: new Date(Date.now() + 1000).toISOString() };
    await post(ALICE, [turn, later]);
    const [stored] = await db.$queryRaw<{ n: bigint }[]>`
      SELECT SUM(input_tokens) AS n FROM events WHERE session_id = ${sid}::uuid`;
    expect(Number((await row(sid))?.totalInputTokens)).toBe(Number(stored?.n));
  });

  describe('session ownership', () => {
    const run = (extra: Record<string, unknown> = {}) =>
      event({
        event_type: 'Stop',
        llm: {
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          cost_usd: 0,
          input_tokens: 1000,
          model: 'claude-sonnet-4-6',
          output_tokens: 0,
        },
        ...extra,
      });

    it("leaves another user's session exactly as it was", async () => {
      await post(ALICE, [run()]);
      const before = await row(sid);

      const ci = { cwd: '/p', git: null, is_resume: false, mode: 'normal', run_kind: 'ci' };
      const res = await post(BOB, [run({ session_context: ci })]);

      expect(res).toMatchObject({ body: { accepted: 1, rejected: 0 }, status: 202 });
      expect(await row(sid)).toEqual(before);
      expect(await db.$queryRaw`SELECT 1 FROM events WHERE session_id = ${sid}::uuid`).toHaveLength(
        1,
      );
      expect(await row(scopedSessionId(BOB, sid))).toMatchObject({ runKind: 'CI', userId: BOB });
    });

    it('does not let a claimed id block its real owner, transcripts included', async () => {
      await post(BOB, [run()]);

      // Before Alice's events arrive the hook must be told to wait, not to give up.
      expect((await upload(ALICE, sid)).status).toBe(404);

      await post(ALICE, [run()]);
      await post(ALICE, [run()]);
      const own = scopedSessionId(ALICE, sid);
      expect(await row(own)).toMatchObject({ totalInputTokens: 2000n, userId: ALICE });

      expect((await upload(ALICE, sid)).status).toBe(201);
      expect((await row(own))?.transcriptS3Key).toContain(own);
      expect((await row(sid))?.transcriptS3Key).toBeNull();
    });

    it('cannot be defeated by claiming the derived id', async () => {
      const target = scopedSessionId(ALICE, sid);
      await post(BOB, [run(), run({ session_id: target })]);
      expect(await row(target)).toBeNull();

      await post(ALICE, [run()]);
      expect(await row(target)).toMatchObject({ userId: ALICE });
    });

    it('survives another user claiming the id between the lookup and the write', async () => {
      let answer: ReturnType<typeof post> | undefined;
      await db.$transaction(async (bob) => {
        const now = new Date();
        await bob.session.create({
          data: { lastEventAt: now, sessionId: sid, startedAt: now, status: 'ACTIVE', userId: BOB },
        });
        // Alice cannot see Bob's row yet, and her insert waits on it.
        answer = post(ALICE, [run()]);
        for (let waiting = 0; waiting === 0; ) {
          const [w] = await db.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          waiting = w?.n ?? 0;
        }
      });

      expect(await answer).toMatchObject({ body: { accepted: 1 }, status: 202 });
      expect(await row(sid)).toMatchObject({ totalInputTokens: 0n, userId: BOB });
      expect(await row(scopedSessionId(ALICE, sid))).toMatchObject({ totalInputTokens: 1000n });
    });
  });

  describe('session end', () => {
    const t0 = new Date(Date.now() - 3 * 60 * 60_000);
    const at = (minutes: number) => new Date(t0.getTime() + minutes * 60_000);
    const ended = async () => (await row(sid))?.endedAt?.getTime();

    it('is the latest Stop, within a batch and across batches', async () => {
      await post(ALICE, [
        event({ ts: at(0) }),
        event({ event_type: 'Stop', ts: at(1) }),
        event({ ts: at(2) }),
        event({ event_type: 'Stop', ts: at(3) }),
      ]);
      expect(await ended()).toBe(at(3).getTime());

      await post(ALICE, [event({ ts: at(60) }), event({ event_type: 'Stop', ts: at(121) })]);
      expect(await ended()).toBe(at(121).getTime());

      // A batch delivered late must not move it back.
      await post(ALICE, [event({ event_type: 'Stop', ts: at(30) })]);
      expect(await ended()).toBe(at(121).getTime());
      expect((await row(sid))?.status).toBe('COMPLETED');
    });

    it('is not set by a subagent finishing', async () => {
      await post(ALICE, [event({ ts: at(0) }), event({ event_type: 'SubagentStop', ts: at(1) })]);
      expect(await row(sid)).toMatchObject({ endedAt: null, status: 'ACTIVE' });
    });

    it('reopens the session on new work, and only on work', async () => {
      const status = async () => (await row(sid))?.status;
      await post(ALICE, [event({ ts: at(0) }), event({ event_type: 'Stop', ts: at(1) })]);
      expect(await status()).toBe('COMPLETED');

      await post(ALICE, [event({ event_type: 'Notification', ts: at(2) })]);
      expect(await status()).toBe('COMPLETED');

      await post(ALICE, [event({ ts: at(5) })]);
      expect(await status()).toBe('ACTIVE');
      // Old news about an earlier turn does not close it.
      await post(ALICE, [event({ event_type: 'Stop', ts: at(3) })]);
      expect(await status()).toBe('ACTIVE');

      await db.session.update({ data: { status: 'ABANDONED' }, where: { sessionId: sid } });
      await post(ALICE, [event({ ts: at(6) })]);
      expect(await status()).toBe('ACTIVE');
      await post(ALICE, [event({ event_type: 'SessionEnd', ts: at(7) })]);
      expect(await status()).toBe('COMPLETED');
    });

    it('is repaired for history by backfill-session-ends', async () => {
      await post(ALICE, [
        event({ ts: at(0) }),
        event({ event_type: 'Stop', ts: at(1) }),
        event({ event_type: 'Stop', ts: at(121) }),
      ]);
      await db.session.update({ data: { endedAt: at(1) }, where: { sessionId: sid } });
      const open = randomUUID();
      await post(ALICE, [event({ session_id: open, ts: at(0) })]);

      await runBackfillSessionEnds(db, logger);

      expect(errors).toEqual([]);
      expect(await ended()).toBe(at(121).getTime());
      expect((await row(open))?.endedAt).toBeNull();
    });
  });

  describe('primary model', () => {
    const MIN = 60_000;
    const t0 = Date.now() - 60 * MIN;
    const turn = (min: number, model: string, agentId?: string) =>
      event({
        event_type: 'Stop',
        llm: {
          cache_creation_tokens: 0,
          cache_read_tokens: 0,
          cost_usd: 0,
          input_tokens: 10,
          model,
          output_tokens: 1,
        },
        metadata: agentId ? { agent_id: agentId } : {},
        ts: new Date(t0 + min * MIN),
      });
    const model = async () => (await row(sid))?.primaryModel;

    it("is the main agent's, though a subagent's turn arrives first in the batch", async () => {
      await post(ALICE, [turn(1, 'claude-haiku-4-5', 'a1'), turn(2, 'claude-opus-4-8')]);
      expect(await model()).toBe('claude-opus-4-8');
    });

    it("is a subagent's until a later batch brings the main agent's", async () => {
      await post(ALICE, [turn(1, 'claude-haiku-4-5', 'a1')]);
      expect(await model()).toBe('claude-haiku-4-5');
      await post(ALICE, [turn(2, 'claude-sonnet-4-6', 'a2')]);
      expect(await model()).toBe('claude-haiku-4-5');
      // The main agent uses the subagent's model too, but later.
      await post(ALICE, [turn(3, 'claude-opus-4-8'), turn(4, 'claude-haiku-4-5')]);
      expect(await model()).toBe('claude-opus-4-8');
    });

    it("keeps the main agent's first model", async () => {
      await post(ALICE, [turn(1, 'claude-opus-4-8')]);
      await post(ALICE, [turn(2, 'claude-opus-4-8', 'a1'), turn(3, 'claude-haiku-4-5', 'a2')]);
      await post(ALICE, [turn(4, 'claude-sonnet-4-6')]);
      expect(await model()).toBe('claude-opus-4-8');
    });
  });

  describe('high_error_rate', () => {
    it('divides by calls with a known outcome and leaves denials out', async () => {
      const call = (n: number, exit: number | null, denied = false) =>
        Array.from({ length: n }, () =>
          event({
            event_type: 'PostToolUse',
            tool: {
              category: 'exec',
              exit_status: exit,
              input_bytes: 1,
              input_hash: null,
              mcp_server: null,
              mcp_tool: null,
              name: 'Bash',
              output_bytes: 1,
              was_denied: denied,
              was_interrupted: false,
            },
          }),
        );
      // 20 of 100 known calls failed. Neither the 300 unknown calls nor the 50 denials count.
      await post(ALICE, [...call(80, 0), ...call(20, 1)]);
      await post(ALICE, call(300, null));
      await post(ALICE, call(50, 1, true));
      expect(await getHighErrorRate(db)).toEqual({
        calls: 100,
        errorRate: 0.2,
        errors: 20,
        severity: 'warn',
      });
      expect(await row(sid)).toMatchObject({
        permissionDenyCount: 50,
        toolCallCount: 450,
        toolErrorCount: 20,
      });
    });
  });

  describe('one unusable event', () => {
    const tool = { name: 'Bash' };
    const llm = {
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
      input_tokens: 0,
      model: 'claude-sonnet-4-6',
      output_tokens: 3_000_000_000,
    };
    const deep = JSON.parse(`${'{"a":'.repeat(500)}1${'}'.repeat(500)}`) as unknown;

    it.each([
      ['a token count Postgres cannot store', { event_type: 'Stop', llm }],
      [
        'a duration Postgres cannot store',
        { event_type: 'PostToolUse', tool: { ...tool, duration_ms: 3e9 } },
      ],
      [
        'a tool name too long to index',
        { event_type: 'PostToolUse', tool: { name: 'x'.repeat(9000) } },
      ],
      ['a timestamp from year 1', { ts: '0001-01-01T00:00:00Z' }],
      ['a timestamp from year 9999', { ts: '9999-01-01T00:00:00Z' }],
      ['bottomless metadata', { metadata: { deep } }],
    ])('is rejected alone: %s', async (_name, bad) => {
      const res = await post(ALICE, [event(), event(bad)]);
      expect(res).toMatchObject({ body: { accepted: 1, rejected: 1 }, status: 202 });
      expect(errors).toEqual([]);
    });

    it('is repaired when only a NUL or a broken surrogate is wrong with it', async () => {
      const res = await post(ALICE, [
        event({
          metadata: { 'k\u0000': 'a\u0000b', lone: '\ud800' },
          session_context: { cwd: '/p\u0000q', git: null, is_resume: false, mode: 'normal' },
        }),
      ]);
      expect(res).toMatchObject({ body: { accepted: 1, rejected: 0 }, status: 202 });
      expect((await row(sid))?.cwd).toBe('/pq');
      const [stored] = await db.$queryRaw<{ metadata: unknown }[]>`
        SELECT metadata FROM events WHERE session_id = ${sid}::uuid`;
      expect(stored?.metadata).toEqual({ k: 'ab', lone: '\ufffd' });
    });

    it('treats ids as case-insensitive, like Postgres does', async () => {
      const upper = {
        event_id: '01906A44-0000-7000-8000-00000000ABCD',
        session_id: sid.toUpperCase(),
      };
      const res = await post(ALICE, [event(upper), event()]);
      expect(res).toMatchObject({ body: { accepted: 2, sessions_touched: 1 }, status: 202 });
      expect((await row(sid))?.userMessageCount).toBe(2);
    });
  });

  it('moves a session and its earlier events to CI once a batch says so', async () => {
    await post(ALICE, [event()]);
    const ci = { cwd: '/p', git: null, is_resume: false, mode: 'normal', run_kind: 'ci' };
    expect((await post(ALICE, [event({ session_context: ci })])).status).toBe(202);

    expect((await row(sid))?.runKind).toBe('CI');
    const kinds = await db.$queryRaw<{ run_kind: string }[]>`
      SELECT run_kind FROM events WHERE session_id = ${sid}::uuid`;
    expect(kinds.map((k) => k.run_kind)).toEqual(['CI', 'CI']);
  });

  it('records when a token was last used, without a write for every batch', async () => {
    const lastUsed = async () =>
      (await db.authToken.findFirstOrThrow({ where: { userId: ALICE } })).lastUsedAt;
    // A new app each time: the token cache would hide the second lookup.
    const deliver = async () => {
      app = createApp(makeTestConfig(), {
        ...makeTestDeps(),
        db,
        logger,
        s3: { bucket: 'transcripts', client: makeMemoryS3().client },
      });
      expect((await post(ALICE, [event()])).status).toBeLessThan(300);
      await new Promise((resolve) => setTimeout(resolve, 100));
    };

    expect(await lastUsed()).toBeNull();
    await deliver();
    const first = await lastUsed();
    expect(first).toBeInstanceOf(Date);
    await deliver();
    expect(await lastUsed()).toEqual(first);

    const old = new Date(Date.now() - 60 * 60_000);
    await db.authToken.updateMany({ data: { lastUsedAt: old }, where: { userId: ALICE } });
    await deliver();
    expect((await lastUsed())?.getTime()).toBeGreaterThan(old.getTime());
    expect((await db.authToken.findFirstOrThrow({ where: { userId: BOB } })).lastUsedAt).toBeNull();
  });

  it('refuses the token of a deactivated user', async () => {
    await db.user.update({ data: { deactivatedAt: new Date() }, where: { id: BOB } });
    expect((await post(BOB, [event()])).status).toBe(401);
  });

  it('scores a session once it settles, and again after it resumed', async () => {
    const scored = async () =>
      (await db.score.findMany({ where: { scorerName: 'session_shape', subjectId: sid } }))[0];

    await post(ALICE, [event()]);
    await runComputeEffectiveness(db, logger);
    expect(await scored()).toBeUndefined();

    await post(ALICE, [event({ event_type: 'Stop' })]);
    await runComputeEffectiveness(db, logger);
    const first = await scored();
    expect(first).toBeDefined();

    // Nothing new: left alone.
    await runComputeEffectiveness(db, logger);
    expect(await scored()).toEqual(first);

    await post(ALICE, [event(), event({ event_type: 'Stop' })]);
    await runComputeEffectiveness(db, logger);
    expect((await scored())?.createdAt.getTime()).toBeGreaterThan(first?.createdAt.getTime() ?? 0);
    expect(errors).toEqual([]);
  });

  it('closes job runs left running by a dead process, but not a live one', async () => {
    await db.jobRun.create({ data: { jobName: 'dead-job' } });
    await db.jobRun.create({ data: { jobName: 'live-job' } });
    await db.$transaction(async (holder) => {
      await holder.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('job:live-job'))`;
      await closeInterruptedRuns(db, logger);
    });
    const runs = await db.jobRun.findMany({ orderBy: { id: 'asc' } });
    expect(runs.map((r) => [r.jobName, r.status])).toEqual([
      ['dead-job', 'error'],
      ['live-job', 'running'],
    ]);
    expect(runs[0]?.finishedAt).not.toBeNull();
  });
});
