import { CONFIGURABLE_JOBS as SHARED_CONFIGURABLE_JOBS } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import { CONFIGURABLE_JOBS, classifyJobMutation, triggerJob, updateJobConfig } from '../src/jobs';
import { audits, makeCtx, makeDb } from './admin-fixtures';

describe('CONFIGURABLE_JOBS', () => {
  it('is the shared definition in @ai-agents-observability/schemas', () => {
    expect([...CONFIGURABLE_JOBS].sort()).toEqual([...SHARED_CONFIGURABLE_JOBS].sort());
  });
});

describe('updateJobConfig', () => {
  const input = { enabled: true, jobName: 'judge-sessions', runHourUtc: 3, runMinuteUtc: 5 };

  it('writes and audits ADMIN_JOB_CONFIG_CHANGED with the before image; enabling judge is tier 2', async () => {
    const db = makeDb();
    db.jobConfig.findUnique.mockResolvedValue({
      enabled: false,
      jobName: 'judge-sessions',
      runHourUtc: 0,
      runMinuteUtc: 0,
    });
    db.jobConfig.updateMany.mockResolvedValue({ count: 1 });
    const r = await updateJobConfig(makeCtx(db), input);
    expect(r).toEqual({ ok: true, value: { message: 'Schedule saved.', tier: 2 } });
    expect(db.jobConfig.updateMany).toHaveBeenCalledWith({
      data: { enabled: true, runHourUtc: 3, runMinuteUtc: 5 },
      where: { jobName: 'judge-sessions' },
    });
    const [row] = audits(db);
    expect(row?.action).toBe('ADMIN_JOB_CONFIG_CHANGED');
    expect(row?.justification).toContain('enabled, scheduled 03:05 UTC');
    expect(row?.justification).toContain('was disabled, 00:00 UTC');
  });

  it('refuses a demoted actor', async () => {
    const db = makeDb({ orgRole: 'MEMBER' });
    expect(await updateJobConfig(makeCtx(db), input)).toMatchObject({ code: 'forbidden' });
    expect(db.jobConfig.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the legacy validation messages', async () => {
    const db = makeDb();
    expect(await updateJobConfig(makeCtx(db), { ...input, jobName: ' ' })).toMatchObject({
      message: 'Missing job name.',
    });
    expect(await updateJobConfig(makeCtx(db), { ...input, runHourUtc: 24 })).toMatchObject({
      message: 'Hour must be 0-23 and minute 0-59.',
    });
    expect(await updateJobConfig(makeCtx(db), { ...input, runHourUtc: Number.NaN })).toMatchObject({
      message: 'Hour must be 0-23 and minute 0-59.',
    });
    expect(
      await updateJobConfig(makeCtx(db), { ...input, jobName: 'run-deletions' }),
    ).toMatchObject({
      message:
        '"run-deletions" has no editable schedule — it runs on a fixed timer or by operator trigger only.',
    });
    db.jobConfig.findUnique.mockResolvedValue(null);
    expect(await updateJobConfig(makeCtx(db), input)).toMatchObject({
      code: 'not_found',
      message: 'Job not found — refresh and try again.',
    });
  });
});

describe('triggerJob', () => {
  it('requires the job to be enabled and audits ADMIN_JOB_TRIGGERED', async () => {
    const db = makeDb();
    db.jobConfig.updateMany.mockResolvedValue({ count: 1 });
    const r = await triggerJob(makeCtx(db), { jobName: 'evaluate-alerts' });
    // evaluate-alerts delivers security alerts: a manual run is tier 2 (review F2).
    expect(r).toMatchObject({ ok: true, value: { tier: 2 } });
    expect(db.jobConfig.updateMany).toHaveBeenCalledWith({
      data: { runRequestedAt: new Date('2026-01-01T00:00:00Z') },
      where: { enabled: true, jobName: 'evaluate-alerts' },
    });
    expect(audits(db)[0]?.action).toBe('ADMIN_JOB_TRIGGERED');
  });

  it('reports a disabled or unknown job and writes no audit row', async () => {
    const db = makeDb();
    db.jobConfig.updateMany.mockResolvedValue({ count: 0 });
    expect(await triggerJob(makeCtx(db), { jobName: 'evaluate-alerts' })).toMatchObject({
      message: 'Job not found or disabled — enable it first, then refresh and try again.',
    });
    expect(db.auditLog.create).not.toHaveBeenCalled();
  });
});

describe('triggerJob, one-off maintenance jobs', () => {
  it('requests a run without a stored row or a schedule, and audits it', async () => {
    const db = makeDb();
    const r = await triggerJob(makeCtx(db), { jobName: 'backfill-redaction' });
    expect(r).toMatchObject({ ok: true, value: { tier: 1 } });
    const now = new Date('2026-01-01T00:00:00Z');
    expect(db.jobConfig.upsert).toHaveBeenCalledWith({
      create: {
        enabled: false,
        jobName: 'backfill-redaction',
        runHourUtc: 0,
        runMinuteUtc: 0,
        runRequestedAt: now,
      },
      update: { runRequestedAt: now },
      where: { jobName: 'backfill-redaction' },
    });
    expect(audits(db)[0]?.action).toBe('ADMIN_JOB_TRIGGERED');
  });

  it('refuses a demoted actor, and jobs that are neither configurable nor maintenance', async () => {
    const db = makeDb({ orgRole: 'MEMBER' });
    expect(await triggerJob(makeCtx(db), { jobName: 'backfill-redaction' })).toMatchObject({
      code: 'forbidden',
    });
    expect(
      await triggerJob(makeCtx(makeDb()), { jobName: 'compute-effectiveness-backfill' }),
    ).toMatchObject({ code: 'invalid_input' });
    expect(db.jobConfig.upsert).not.toHaveBeenCalled();
  });

  it('never gives a maintenance job a schedule', async () => {
    expect(
      await updateJobConfig(makeCtx(makeDb()), {
        enabled: true,
        jobName: 'repair-claude-usage-apply',
        runHourUtc: 1,
        runMinuteUtc: 0,
      }),
    ).toMatchObject({ code: 'invalid_input' });
  });
});

describe('classifyJobMutation', () => {
  it.each(['repair-claude-usage-apply', 'reprice-events-apply', 'sweep-retention'])(
    'a run of %s, which rewrites or deletes data, is tier 2',
    (jobName) => expect(classifyJobMutation({ jobName, kind: 'trigger' })).toBe(2),
  );

  it('flags enabling judge-sessions and disabling sweep-retention', () => {
    expect(
      classifyJobMutation({
        enabled: true,
        jobName: 'judge-sessions',
        kind: 'config',
        wasEnabled: false,
      }),
    ).toBe(2);
    expect(
      classifyJobMutation({
        enabled: true,
        jobName: 'judge-sessions',
        kind: 'config',
        wasEnabled: true,
      }),
    ).toBe(1);
    expect(
      classifyJobMutation({ enabled: false, jobName: 'sweep-retention', kind: 'config' }),
    ).toBe(2);
    expect(classifyJobMutation({ enabled: false, jobName: 'refresh-caggs', kind: 'config' })).toBe(
      1,
    );
  });

  it('treats every change to or run of evaluate-alerts as tier 2 (review F2)', () => {
    for (const enabled of [true, false]) {
      for (const wasEnabled of [true, false]) {
        expect(
          classifyJobMutation({ enabled, jobName: 'evaluate-alerts', kind: 'config', wasEnabled }),
        ).toBe(2);
      }
    }
    expect(classifyJobMutation({ jobName: 'evaluate-alerts', kind: 'trigger' })).toBe(2);
    expect(classifyJobMutation({ jobName: 'refresh-caggs', kind: 'trigger' })).toBe(1);
  });
});
