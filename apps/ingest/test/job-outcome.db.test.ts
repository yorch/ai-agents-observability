// NEVER run against a shared database: it deletes job_runs rows.
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/job-outcome.db.test.ts
import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { itemOutcome, withJobRun } from '../src/jobs/job-run';
import { triggerJob } from '../src/jobs/scheduler';
import { runSendReportDigest } from '../src/jobs/send-report-digest';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('job run outcomes (real Postgres)', () => {
  let db: PrismaClient;
  const JOBS = ['outcome-test', 'judge-sessions', 'sync-jira', 'send-report-digest'];
  const clear = () => db.jobRun.deleteMany({ where: { jobName: { in: JOBS } } });
  const lastRun = (jobName: string) =>
    db.jobRun.findFirst({ orderBy: { id: 'desc' }, where: { jobName } });

  beforeAll(() => {
    db = createClient(DATABASE_URL as string);
  });
  beforeEach(async () => {
    await clear();
    await db.alertChannelConfig.deleteMany({});
  });
  afterAll(async () => {
    await clear();
    await db.$disconnect();
  });

  it('records some failed items as partly failed, with the count', async () => {
    await withJobRun(db, 'outcome-test', undefined, async () => itemOutcome(2, 5, 'transcripts'));
    expect(await lastRun('outcome-test')).toMatchObject({
      errorText: '2 of 5 transcripts failed. Check the ingest logs.',
      status: 'partial',
    });
  });

  it('records what a successful run found', async () => {
    await withJobRun(db, 'outcome-test', undefined, async () => ({ summary: 'Read 3.' }));
    expect(await lastRun('outcome-test')).toMatchObject({
      errorText: 'Read 3.',
      status: 'success',
    });
  });

  it('records every item failing as an error', async () => {
    await withJobRun(db, 'outcome-test', undefined, async () => itemOutcome(5, 5, 'transcripts'));
    expect(await lastRun('outcome-test')).toMatchObject({ status: 'error' });
  });

  it.each([
    ['judge-sessions', 'JUDGE_ANTHROPIC_API_KEY'],
    ['sync-jira', 'JIRA_BASE_URL'],
  ])('a %s run that is not configured says what to set', async (job, setting) => {
    await triggerJob({ db } as never, job);
    const run = await lastRun(job);
    expect(run?.status).toBe('error');
    expect(run?.errorText).toContain(setting);
  });

  it('a digest that reaches no channel is not a success', async () => {
    await runSendReportDigest(db);
    expect(await lastRun('send-report-digest')).toMatchObject({
      errorText: 'No notification channel is enabled. Add one in Admin > Alerts.',
      status: 'error',
    });
  });
});
