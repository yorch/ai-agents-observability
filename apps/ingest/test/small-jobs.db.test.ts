import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const sent = vi.hoisted(() => [] as { description: string }[]);
vi.mock('../src/lib/notify/channel', () => ({
  dispatchAlert: async (_db: unknown, _channels: unknown, payload: { description: string }) => {
    sent.push(payload);
    return { failed: 0, sent: 1 };
  },
}));

import { runEvaluateAlerts } from '../src/jobs/evaluate-alerts';
import { runSendReportDigest } from '../src/jobs/send-report-digest';
import { runSweepAuthTokens } from '../src/jobs/sweep-auth-tokens';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const ANN = '00000000-0000-4000-8000-0000000e0001';
const GONE = '00000000-0000-4000-8000-0000000e0002';
const PRIVATE = '00000000-0000-4000-8000-0000000e0003';
const USERS = [ANN, GONE, PRIVATE];
const DAY = 86_400_000;

describe.skipIf(!RUN_DB_TESTS)('small jobs (against a real Postgres)', () => {
  let db: PrismaClient;
  let n = 0;
  const session = (userId: string, startedAt: Date, cost: number) =>
    db.session.create({
      data: {
        agentType: 'CLAUDE_CODE',
        cwd: '/tmp',
        lastEventAt: startedAt,
        sessionId: `00000000-0000-4000-8000-0000000e1${String(n++).padStart(3, '0')}`,
        startedAt,
        status: 'COMPLETED',
        totalCostUsd: cost,
        userId,
      },
    });
  const clear = async () => {
    await db.session.deleteMany({ where: { userId: { in: USERS } } });
    await db.user.deleteMany({ where: { id: { in: USERS } } });
    await db.jobRun.deleteMany({ where: { jobName: 'send-report-digest' } });
    await db.alertEvent.deleteMany({ where: { rule: { ruleType: 'spend_spike' } } });
  };

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });
  beforeEach(async () => {
    n = 0;
    sent.length = 0;
    await clear();
    for (const id of USERS) {
      await db.user.create({ data: { displayName: id, githubLogin: `small-jobs-${id}`, id } });
    }
  });
  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  it('the digest leaves out deactivated users and people who do not share with the org', async () => {
    await db.user.update({ data: { deactivatedAt: new Date() }, where: { id: GONE } });
    await db.visibilityPolicy.create({ data: { shareMetadataWithOrg: false, userId: PRIVATE } });
    const at = new Date(Date.now() - DAY);
    await session(ANN, at, 1.5);
    await session(GONE, at, 100);
    await session(PRIVATE, at, 100);
    await runSendReportDigest(db);
    expect(sent[0]?.description).toContain('1 interactive sessions and $1.50');
  });

  it('a scheduled digest is weekly; a manual one always sends', async () => {
    const run = () => runSendReportDigest(db, undefined, '', undefined, { scheduled: true });
    await run();
    await run();
    expect(sent).toHaveLength(1);
    await runSendReportDigest(db);
    expect(sent).toHaveLength(2);
    await db.jobRun.updateMany({
      data: { startedAt: new Date(Date.now() - 7 * DAY) },
      where: { jobName: 'send-report-digest' },
    });
    await run();
    expect(sent).toHaveLength(3);
  });

  it('spend_spike is silent on steady spend, fires on a rise, and ignores hidden people', async () => {
    const events = () =>
      db.alertEvent.findMany({ where: { resolvedAt: null, rule: { ruleType: 'spend_spike' } } });
    const noon = new Date();
    noon.setUTCHours(12, 0, 0, 0);
    const ago = (days: number) => new Date(noon.getTime() - days * DAY);
    for (let d = 1; d <= 21; d++) {
      await session(ANN, ago(d), 95 + ((d * 7) % 11));
    }
    await runEvaluateAlerts(db);
    expect(await events()).toHaveLength(0);

    await db.user.update({ data: { deactivatedAt: new Date() }, where: { id: GONE } });
    await session(GONE, ago(2), 5000);
    await runEvaluateAlerts(db);
    expect(await events()).toHaveLength(0);

    await session(ANN, ago(2), 5000);
    await runEvaluateAlerts(db);
    expect((await events()).map((e) => e.severity)).toEqual(['critical']);
  });

  it('deletes only refresh tokens that died over a month ago', async () => {
    const old = new Date(Date.now() - 31 * DAY);
    const later = new Date(Date.now() + DAY);
    const token = (tokenHash: string, kind: 'HOOK' | 'REFRESH', dates: object) =>
      db.authToken.create({ data: { expiresAt: later, kind, tokenHash, userId: ANN, ...dates } });
    await token('expired', 'REFRESH', { expiresAt: old });
    await token('revoked', 'REFRESH', { revokedAt: old });
    await token('just-revoked', 'REFRESH', { revokedAt: new Date() });
    await token('live', 'REFRESH', {});
    await token('hook', 'HOOK', { expiresAt: old, revokedAt: old });
    await runSweepAuthTokens(db);
    const left = await db.authToken.findMany({ where: { userId: ANN } });
    expect(left.map((t) => t.tokenHash).sort()).toEqual(['hook', 'just-revoked', 'live']);
  });
});
