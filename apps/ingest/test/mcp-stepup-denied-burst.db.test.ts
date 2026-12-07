import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { evalMcpStepupDeniedBurst } from '../src/jobs/evaluate-alerts';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

// The evaluator is one SQL statement: a per-user sliding RANGE window over audit_log
// whose bound is a bound parameter, a `ts > cursor` filter on the window's current row,
// and a HAVING. A canned-rows unit test cannot reach any of that, so this runs it
// against real Postgres at the window edges.
//
// Time is injected (`now`) and set far in the future (2099) so rows already present in
// a shared dev database can neither match the evaluator's read range nor outrank the
// job_runs cursor row inserted here.
describe.skipIf(!RUN_DB_TESTS)('evalMcpStepupDeniedBurst SQL (real Postgres)', () => {
  let db: PrismaClient;
  const NOW = Date.parse('2099-01-02T00:00:00Z');
  // Cursor: the last successful evaluate-alerts run.
  const CURSOR = new Date('2099-01-01T00:00:00Z');
  const MIN = 60_000;
  const uid = (n: number) => `00000000-0000-4000-8000-0000000e${String(n).padStart(4, '0')}`;
  const users = [1, 2, 3, 4, 5, 6, 7].map(uid);
  let cursorRunId: bigint;

  async function denials(userId: string | null, ...at: Date[]): Promise<void> {
    for (const ts of at) {
      await db.auditLog.create({ data: { action: 'MCP_STEPUP_DENIED', actorUserId: userId, ts } });
    }
  }
  const after = (ms: number) => new Date(CURSOR.getTime() + ms);
  const T = 60 * MIN; // an instant one hour after the cursor, clear of every edge
  const evaluate = (params: Record<string, unknown> = {}) =>
    evalMcpStepupDeniedBurst(db, params, NOW);
  const firedUsers = (r: Awaited<ReturnType<typeof evaluate>>) =>
    ((r?.details.users as { userId: string }[] | undefined) ?? []).map((u) => u.userId);

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    for (const id of users) {
      await db.user.upsert({
        create: { githubLogin: `burst-test-${id.slice(-4)}`, id },
        update: {},
        where: { id },
      });
    }
    const run = await db.jobRun.create({
      data: {
        finishedAt: CURSOR,
        jobName: 'evaluate-alerts',
        startedAt: CURSOR,
        status: 'success',
      },
    });
    cursorRunId = run.id;
  });

  afterEach(async () => {
    await db.auditLog.deleteMany({
      where: { action: 'MCP_STEPUP_DENIED', ts: { gte: new Date('2098-01-01T00:00:00Z') } },
    });
  });

  afterAll(async () => {
    await db.auditLog.deleteMany({ where: { actorUserId: { in: users } } });
    await db.jobRun.delete({ where: { id: cursorRunId } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  it('fires at exactly the threshold and not one denial below', async () => {
    await denials(uid(1), after(T), after(T + MIN), after(T + 2 * MIN));
    await denials(uid(2), after(T), after(T + MIN));
    const r = await evaluate();
    expect(firedUsers(r)).toEqual([uid(1)]);
    expect(r?.details).toMatchObject({ count: 3, distinctUsers: 1 });
  });

  it('counts rows exactly windowMinutes apart (inclusive) but not one second further', async () => {
    await denials(uid(1), after(T), after(T + 7.5 * MIN), after(T + 15 * MIN));
    await denials(uid(2), after(T), after(T + 7 * MIN), after(T + 15 * MIN + 1000));
    expect(firedUsers(await evaluate())).toEqual([uid(1)]);
    expect(firedUsers(await evaluate({ windowMinutes: 16 }))).toEqual([uid(1), uid(2)]);
  });

  it('ignores rows with no actor, even when they would complete a window', async () => {
    await denials(null, after(T), after(T + MIN), after(T + 2 * MIN));
    expect(await evaluate()).toBeNull();
    await denials(uid(1), after(T + 3 * MIN), after(T + 4 * MIN));
    expect(await evaluate()).toBeNull();
  });

  it('never sums different users into one window', async () => {
    await denials(uid(1), after(T), after(T + MIN));
    await denials(uid(2), after(T + 2 * MIN), after(T + 3 * MIN));
    await denials(uid(3), after(T + 4 * MIN));
    expect(await evaluate()).toBeNull();
  });

  it('counts a burst that straddles the cursor, but not one wholly before it', async () => {
    // Two denials before the last successful run, one after: the run before could not
    // see the third, this one must complete the window.
    await denials(uid(1), after(-60_000), after(-30_000), after(60_000));
    // Entirely before the cursor: already evaluated by that run, not fired again.
    await denials(uid(2), after(-10 * MIN), after(-9 * MIN), after(-8 * MIN));
    const r = await evaluate();
    expect(firedUsers(r)).toEqual([uid(1)]);
  });

  it('does not reach back past the cursor beyond one window', async () => {
    // Earlier than cursor - windowMinutes: cannot be part of a window ending after it.
    await denials(uid(1), after(-20 * MIN), after(1000), after(2000));
    expect(await evaluate()).toBeNull();
  });

  it('caps the cursor at seven days when runs were skipped', async () => {
    const stale = await db.jobRun.create({
      data: {
        finishedAt: new Date(NOW - 30 * 86_400_000),
        jobName: 'evaluate-alerts',
        startedAt: new Date(NOW - 30 * 86_400_000),
        status: 'success',
      },
    });
    // Make the stale row the newest success row by moving the real cursor row aside.
    await db.jobRun.update({ data: { status: 'error' }, where: { id: cursorRunId } });
    try {
      const day = 86_400_000;
      await denials(uid(1), ...[8, 8, 8].map((d, i) => new Date(NOW - d * day + i * MIN)));
      await denials(uid(2), ...[6, 6, 6].map((d, i) => new Date(NOW - d * day + i * MIN)));
      expect(firedUsers(await evaluate())).toEqual([uid(2)]);
    } finally {
      await db.jobRun.update({ data: { status: 'success' }, where: { id: cursorRunId } });
      await db.jobRun.delete({ where: { id: stale.id } });
    }
  });
});
