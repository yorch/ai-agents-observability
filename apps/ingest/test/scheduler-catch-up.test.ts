import type { PrismaClient } from '@ai-agents-observability/db';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { lastDueAt, startScheduler } from '../src/jobs/scheduler';

const LONG_AGO = new Date('2026-01-01T00:00:00Z');

function start(
  jobs: { at: [number, number]; name: string; updatedAt?: Date }[],
  lastRuns: Record<string, Date> = {},
) {
  const info = vi.fn();
  const groupBy = vi.fn(async () =>
    Object.entries(lastRuns).map(([jobName, startedAt]) => ({ _max: { startedAt }, jobName })),
  );
  const db = {
    $executeRaw: vi.fn(async () => 0),
    // No lock: every dispatched job returns at once.
    $queryRaw: vi.fn(async () => [{ pg_try_advisory_lock: false }]),
    $transaction: vi.fn(async (fn: (tx: unknown) => unknown) =>
      fn({ $queryRaw: async () => [{ locked: false }] }),
    ),
    jobConfig: {
      findMany: vi.fn(async () =>
        jobs.map((j) => ({
          enabled: true,
          jobName: j.name,
          runHourUtc: j.at[0],
          runMinuteUtc: j.at[1],
          runRequestedAt: null,
          updatedAt: j.updatedAt ?? LONG_AGO,
        })),
      ),
    },
    jobRun: { groupBy },
  };
  const scheduler = startScheduler({
    db: db as unknown as PrismaClient,
    logger: { debug: vi.fn(), error: vi.fn(), info, warn: vi.fn() },
  } as never);
  const fired = () =>
    info.mock.calls
      .filter(([, msg]) => msg === 'Scheduler: firing scheduled jobs')
      .map(([fields]) => (fields as { jobNames: string[] }).jobNames);
  const completed = (name: string) =>
    info.mock.calls.filter(
      ([fields, msg]) =>
        msg === 'Scheduler: job completed' && (fields as { jobName: string }).jobName === name,
    ).length;
  return { completed, fired, groupBy, scheduler };
}

describe('scheduled runs', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-06-10T09:30:00Z') });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const tick = (minutes = 1) => vi.advanceTimersByTimeAsync(minutes * 60_000);

  it('catches up a run missed while ingest was down, once', async () => {
    const { fired } = start([{ at: [6, 0], name: 'link-turn-events' }], {
      'link-turn-events': new Date('2026-06-09T06:00:20Z'),
    });
    await tick(5);
    expect(fired()).toEqual([['link-turn-events']]);
  });

  it('leaves alone a job that already ran since it was due', async () => {
    const { fired } = start([{ at: [6, 0], name: 'link-turn-events' }], {
      'link-turn-events': new Date('2026-06-10T06:00:20Z'),
    });
    await tick(5);
    expect(fired()).toEqual([]);
  });

  it('does not run a job for a time before it was configured', async () => {
    const { fired } = start([
      { at: [6, 0], name: 'link-turn-events', updatedAt: new Date('2026-06-10T09:29:00Z') },
    ]);
    await tick(5);
    expect(fired()).toEqual([]);
  });

  it('runs several missed jobs in the order they were due', async () => {
    const { fired } = start([
      { at: [6, 15], name: 'compute-cost-attribution' },
      { at: [6, 10], name: 'link-turn-events' },
      { at: [23, 0], name: 'evaluate-alerts' },
    ]);
    await tick();
    expect(fired()).toEqual([['evaluate-alerts', 'link-turn-events', 'compute-cost-attribution']]);
  });

  it('still fires daily on time', async () => {
    const { fired } = start([{ at: [9, 32], name: 'link-turn-events' }], {
      'link-turn-events': new Date('2026-06-09T09:32:10Z'),
    });
    await tick();
    expect(fired()).toEqual([]);
    await tick();
    expect(fired()).toHaveLength(1);
    await tick(24 * 60 + 1);
    expect(fired()).toHaveLength(2);
  });

  it('waits for the next tick when job history cannot be read', async () => {
    const { fired, groupBy } = start([{ at: [6, 0], name: 'link-turn-events' }]);
    groupBy.mockRejectedValueOnce(new Error('db down'));
    await tick();
    expect(fired()).toEqual([]);
    await tick();
    expect(fired()).toHaveLength(1);
  });

  it('dispatches nothing after stop()', async () => {
    const { fired, scheduler } = start([{ at: [6, 0], name: 'link-turn-events' }]);
    expect(await scheduler.stop(1000)).toBe(true);
    await tick(5);
    expect(fired()).toEqual([]);
  });
});

describe('fixed-interval jobs', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2026-06-10T09:30:00Z') });
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  const tick = (minutes = 1) => vi.advanceTimersByTimeAsync(minutes * 60_000);

  it('runs a job that came due while restarts kept resetting the clock', async () => {
    const { completed } = start([], { 'run-deletions': new Date('2026-06-10T03:30:00Z') });
    await tick();
    expect(completed('run-deletions')).toBe(1);
  });

  it('does not run one again after a restart until its interval has passed', async () => {
    const { completed } = start([], { 'run-deletions': new Date('2026-06-10T09:00:00Z') });
    await tick(5 * 60);
    expect(completed('run-deletions')).toBe(0);
    await tick(31);
    expect(completed('run-deletions')).toBe(1);
  });

  it('keeps the interval for a job that never writes a run row', async () => {
    const { completed } = start([]);
    await tick(30);
    expect(completed('sweep-stale-hosts')).toBe(1);
    await tick(31);
    expect(completed('sweep-stale-hosts')).toBe(2);
  });
});

describe('lastDueAt', () => {
  it('is today when the time has passed and yesterday when it has not', () => {
    const now = new Date('2026-03-01T06:00:00Z');
    expect(lastDueAt(now, 6, 0).toISOString()).toBe('2026-03-01T06:00:00.000Z');
    expect(lastDueAt(now, 6, 1).toISOString()).toBe('2026-02-28T06:01:00.000Z');
  });
});
