import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import type { Logger } from 'pino';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { refreshCaggs } from '../src/jobs/refresh-caggs';
import { runDeletions } from '../src/jobs/run-deletions';
import { PENDING_ERASURE_PREFIX } from '../src/lib/pending-erasure';
import { makeMemoryS3 } from './helpers';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// The job once reported success while failing for every user with a session, and its only
// test used a fake database. Foreign keys, compressed chunks and continuous aggregates are
// the whole subject here, so this needs a real Timescale. Same gate as the other
// *.db.test.ts files.
describe.skipIf(!RUN_DB_TESTS)('runDeletions (against a real Timescale)', () => {
  let db: PrismaClient;

  const GONE = '00000000-0000-4000-8000-0000000d0001';
  const STAYS = '00000000-0000-4000-8000-0000000d0002';
  const REPO = '00000000-0000-4000-8000-0000000d0003';
  const USERS = [STAYS, GONE];
  // Past the 7-day compression policy, and past the 32 days the aggregate policy revisits.
  const OLD = new Date('2026-01-20T12:00:00Z');
  const session = (userId: string) => userId.replace('0000000d', '0000000e');
  const transcript = (userId: string) => `transcripts/${userId}.zst`;
  const rationale = (userId: string) => `judge-rationales/${session(userId)}/v1.json`;

  const errors: unknown[] = [];
  const logger = {
    error: (...args: unknown[]) => errors.push(args),
    info: () => {},
    warn: () => {},
  } as unknown as Logger;

  let store: ReturnType<typeof makeMemoryS3>;
  const run = (s3 = store) => runDeletions(db, s3.client, 'transcripts', logger);
  const lastRun = () =>
    db.jobRun.findFirstOrThrow({ orderBy: { id: 'desc' }, where: { jobName: 'run-deletions' } });

  /** Rows left per table for a user; every table that can name one. */
  async function footprint(userId: string): Promise<Record<string, number>> {
    const sid = session(userId);
    const [row] = await db.$queryRaw<Record<string, number>[]>`
      SELECT
        (SELECT count(*) FROM users WHERE id = ${userId}::uuid)::int AS users,
        (SELECT count(*) FROM sessions WHERE user_id = ${userId}::uuid)::int AS sessions,
        (SELECT count(*) FROM events WHERE user_id = ${userId}::uuid)::int AS events,
        (SELECT count(*) FROM scores WHERE subject_id = ${sid})::int AS scores,
        (SELECT count(*) FROM session_feedback WHERE user_id = ${userId}::uuid)::int AS feedback,
        (SELECT count(*) FROM transcript_index WHERE session_id = ${sid}::uuid)::int AS search,
        (SELECT count(*) FROM session_pr_links WHERE session_id = ${sid}::uuid)::int AS pr_links,
        (SELECT count(*) FROM access_grants WHERE target_user_id = ${userId}::uuid)::int AS grants,
        (SELECT count(*) FROM pr_rollups WHERE ${userId} = ANY(contributing_user_ids))::int AS rollups,
        (SELECT count(*) FROM daily_cost_by_user WHERE user_id = ${userId}::uuid)::int AS cost_by_user,
        (SELECT count(*) FROM daily_cost_by_model WHERE user_id = ${userId}::uuid)::int AS cost_by_model,
        (SELECT count(*) FROM daily_tool_usage WHERE user_id = ${userId}::uuid)::int AS tool_usage`;
    return row ?? {};
  }

  async function clean(): Promise<void> {
    await db.$executeRaw`DELETE FROM events WHERE user_id = ANY(${USERS}::uuid[])`;
    await db.$executeRaw`DELETE FROM scores WHERE subject_id = ANY(${USERS.map(session)})`;
    await db.sessionFeedback.deleteMany({ where: { userId: { in: USERS } } });
    await db.accessGrant.deleteMany({ where: { targetUserId: { in: USERS } } });
    await db.session.deleteMany({ where: { userId: { in: USERS } } });
    await db.repo.deleteMany({ where: { id: REPO } });
    await db.auditLog.deleteMany({ where: { actorUserId: { in: USERS } } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.jobRun.deleteMany({ where: { jobName: 'run-deletions' } });
  }

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });

  beforeEach(async () => {
    errors.length = 0;
    store = makeMemoryS3();
    await clean();

    await db.repo.create({ data: { githubName: 'erase', githubOwner: 'erase', id: REPO } });
    await db.pullRequest.create({
      data: {
        authorGithubLogin: 'x',
        githubId: 990_001n,
        prNumber: 1,
        repoId: REPO,
        state: 'OPEN',
      },
    });
    for (const userId of USERS) {
      const sessionId = session(userId);
      await db.user.create({ data: { githubLogin: `erase-${userId}`, id: userId } });
      await db.session.create({
        data: {
          lastEventAt: OLD,
          sessionId,
          startedAt: OLD,
          status: 'COMPLETED',
          transcriptS3Key: transcript(userId),
          userId,
        },
      });
      await db.sessionPRLink.create({
        data: { linkSource: 'SESSION_START', prNumber: 1, repoId: REPO, sessionId },
      });
      await db.sessionFeedback.create({ data: { note: 'private note', sessionId, userId } });
      await db.accessGrant.create({
        data: {
          granteeUserId: STAYS,
          justification: 'about them',
          scope: 'USER_SESSIONS',
          targetUserId: userId,
        },
      });
      await db.score.create({
        data: {
          rationaleRef: rationale(userId),
          scorerName: 'judge_task_completion',
          scorerVersion: 1,
          source: 'JUDGE',
          subjectId: sessionId,
          subjectType: 'SESSION',
        },
      });
      await db.$executeRaw`
        INSERT INTO transcript_index (session_id, message_idx, role, content_text)
        VALUES (${sessionId}::uuid, 0, 'user', 'private text')`;
      // One old day (compressed below) and one recent one.
      await db.$executeRaw`
        INSERT INTO events (event_id, session_id, user_id, ts, event_type, tool_name,
                            tool_category, model, cost_usd)
        SELECT gen_random_uuid(), ${sessionId}::uuid, ${userId}::uuid, t.ts, 'PostToolUse',
               'Bash', 'exec', 'm', 1
        FROM (SELECT ${OLD}::timestamptz + g * INTERVAL '1 second' AS ts
              FROM generate_series(1, 50) g
              UNION ALL SELECT NOW()) t`;
      for (const key of [transcript(userId), rationale(userId)]) {
        store.objects.set(key, { body: new Uint8Array(), lastModified: OLD });
      }
    }
    await db.pRRollup.create({
      data: {
        contributingSessionIds: USERS.map(session),
        contributingUserIds: USERS,
        prNumber: 1,
        repoId: REPO,
        totalCostUsd: 100,
      },
    });
    await db.$queryRaw`
      SELECT compress_chunk(c, if_not_compressed => true)::text
      FROM show_chunks('events', older_than => INTERVAL '7 days') c`;
    await refreshCaggs(db);
    await db.deletionRequest.create({ data: { userId: GONE } });
  }, 60_000);

  afterAll(async () => {
    await clean();
    await db.$disconnect();
  });

  it('removes every trace of the user and nothing of anyone else', async () => {
    const before = await footprint(GONE);
    expect(Object.entries(before).filter(([, n]) => n === 0)).toEqual([]);
    const [{ compressed } = { compressed: 0 }] = await db.$queryRaw<{ compressed: number }[]>`
      SELECT count(*)::int AS compressed FROM timescaledb_information.chunks
      WHERE hypertable_name = 'events' AND is_compressed`;
    expect(compressed).toBeGreaterThan(0);
    const others = await footprint(STAYS);

    await run();

    expect(errors).toEqual([]);
    expect(await lastRun()).toMatchObject({ errorText: null, status: 'success' });
    expect(Object.entries(await footprint(GONE)).filter(([, n]) => n !== 0)).toEqual([]);
    expect(await footprint(STAYS)).toEqual(others);
    expect([...store.objects.keys()].sort()).toEqual([rationale(STAYS), transcript(STAYS)]);
    // The PR's own totals describe the PR and stay.
    const rollup = await db.pRRollup.findFirstOrThrow({ where: { repoId: REPO } });
    expect(rollup.contributingSessionIds).toEqual([session(STAYS)]);
    expect(Number(rollup.totalCostUsd)).toBe(100);
  }, 60_000);

  it('takes the email and login of the user out of the audit rows of others', async () => {
    await db.user.update({
      data: { email: 'go.ne@corp.example', githubLogin: 'gone_dev' },
      where: { id: GONE },
    });
    const texts = [
      ['Shared with Go.Ne@corp.example for 7 days', 'Shared with [deleted account] for 7 days'],
      ['[@Gone_Dev] INC-1', '[deleted account] INC-1'],
      // Addresses that only contain theirs, and `.`/`_` as literals, belong to someone else.
      ['notgo.ne@corp.example', 'notgo.ne@corp.example'],
      ['go.ne@corp.example.org', 'go.ne@corp.example.org'],
      ['goXne@corp.example [@goneXdev]', 'goXne@corp.example [@goneXdev]'],
      ['ask go.ne@corp.example.', 'ask [deleted account].'],
    ];
    for (const [justification] of texts) {
      await db.auditLog.create({
        data: { action: 'GRANT_APPROVED', actorUserId: STAYS, justification: justification ?? '' },
      });
    }
    await run();
    expect(errors).toEqual([]);
    const rows = await db.auditLog.findMany({
      orderBy: { id: 'asc' },
      where: { actorUserId: STAYS },
    });
    expect(rows.map((r) => r.justification)).toEqual(texts.map(([, after]) => after));
  }, 60_000);

  it('erases a user who asked twice without reporting a failure', async () => {
    await db.deletionRequest.create({ data: { userId: GONE } });
    await run();
    expect(await lastRun()).toMatchObject({ status: 'success' });
    expect(await db.user.count({ where: { id: GONE } })).toBe(0);
  }, 60_000);

  it('touches neither rows nor objects, and reports an error, when the keys cannot be saved', async () => {
    const before = await footprint(GONE);
    const down = {
      send: async (cmd: { constructor: { name: string } }) => {
        if (cmd.constructor.name === 'PutObjectCommand') {
          throw new Error('s3 down');
        }
        return (store.client.send as (c: unknown) => Promise<unknown>)(cmd);
      },
    };
    await run({ ...store, client: down as unknown as typeof store.client });

    expect(await lastRun()).toMatchObject({ status: 'error' });
    expect((await lastRun()).errorText).toContain('s3 down');
    expect(await footprint(GONE)).toEqual(before);
    expect(store.objects.has(transcript(GONE))).toBe(true);
  }, 60_000);

  it('remembers objects it could not delete and finishes on the next run', async () => {
    store.undeletable.add(rationale(GONE));
    await run();

    expect(await db.user.count({ where: { id: GONE } })).toBe(0);
    expect(await lastRun()).toMatchObject({ status: 'error' });
    expect(store.objects.has(rationale(GONE))).toBe(true);

    store.undeletable.clear();
    await run();

    expect(await lastRun()).toMatchObject({ status: 'success' });
    expect(store.objects.has(rationale(GONE))).toBe(false);
    expect([...store.objects.keys()].some((k) => k.startsWith(PENDING_ERASURE_PREFIX))).toBe(false);
  }, 60_000);

  it('holds the request of the last org admin until there is another one', async () => {
    const otherAdmins = await db.user.findMany({
      where: { deactivatedAt: null, id: { notIn: USERS }, orgRole: 'ORG_ADMIN' },
    });
    expect(otherAdmins).toEqual([]);
    await db.user.update({ data: { orgRole: 'ORG_ADMIN' }, where: { id: GONE } });

    await run();
    expect(await lastRun()).toMatchObject({ status: 'error' });
    expect((await lastRun()).errorText).toContain('last active org admin');
    expect(await db.user.findUnique({ where: { id: GONE } })).toMatchObject({
      deactivatedAt: null,
    });
    expect(store.objects.has(transcript(GONE))).toBe(true);

    await db.user.update({ data: { orgRole: 'ORG_ADMIN' }, where: { id: STAYS } });
    await run();
    expect(await lastRun()).toMatchObject({ status: 'success' });
    expect(await db.user.count({ where: { id: GONE } })).toBe(0);
  }, 60_000);
});
