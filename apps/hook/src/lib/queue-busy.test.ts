import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claimWithRetry } from './drainer-spawn';
import { ENQUEUE_BUDGET_MS, isBusy, openQueue, retryBusy } from './queue';
import { openQueueReader } from './queue-reader';

// bun:sqlite's busy_timeout defaults to 0, so a writer that met another writer
// failed instantly with SQLITE_BUSY: the hook dropped the event, and in the
// flusher a throw from drain/dropExpired (the only reader calls outside its
// inner try) escaped the loop. The competing writer is a separate process
// holding the lock; each test also asserts the call returned only after the
// holder's own lock-acquired timestamp plus the hold, so it cannot pass without
// having waited on the lock.

// The hook's busy_timeout is 100ms, so its hold must be shorter than that; the
// flusher's is 5000ms, so its hold can be long enough to be insensitive to
// scheduling jitter.
const HOOK_HOLD_MS = 70;
// Longer than the hook's busy timeout, shorter than its retry budget.
const OUTLASTS_ONE_TIMEOUT_MS = 250;
const READER_HOLD_MS = 300;
const CLOCK_SLACK_MS = 5;
const HOLDER = join(import.meta.dir, 'queue-lock-holder.ts');

// One attempt can wait a full busy timeout past the budget, and the rest is scheduling
// slack for a 2-vCPU runner: generous on purpose. What it must still catch is a bound that
// scales with the number of events (10 x ~600 ms), which is several times larger.
const HOOK_BUSY_TIMEOUT_MS = 100;
const SLACK_MS = 1_000;
const MAX_HOOK_WAIT_MS = ENQUEUE_BUDGET_MS + HOOK_BUSY_TIMEOUT_MS + SLACK_MS;

let tmpHome: string;

beforeEach(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'aiot-busy-test-'));
  process.env.AIOT_HOME = tmpHome;
});

afterEach(() => {
  rmSync(tmpHome, { force: true, recursive: true });
  delete process.env.AIOT_HOME;
});

type Held = {
  /** Resolves when the holder process has exited (lock released). */
  released: Promise<number>;
  /** When a timed hold lets go (epoch ms); Infinity for a `signal` hold. */
  releaseAt: number;
  /** Let a `signal` hold go. */
  release(): void;
};

/**
 * Hold the write lock from another process, for a fixed time or (`'signal'`) until
 * `release()`. A signal hold is deterministic: "still held when the deadline passes"
 * does not depend on how long the box takes to run the test.
 */
async function holdWriteLock(dbPath: string, hold: number | 'signal'): Promise<Held> {
  const proc = Bun.spawn([process.execPath, HOLDER, dbPath, String(hold)], {
    stdin: 'pipe',
    stdout: 'pipe',
  });
  const out = proc.stdout.getReader();
  const line = new TextDecoder().decode((await out.read()).value); // `locked <epoch ms>`
  out.releaseLock();
  return {
    release() {
      try {
        proc.stdin.write('go\n');
        proc.stdin.flush();
        proc.stdin.end();
      } catch {
        // already gone
      }
    },
    releaseAt: hold === 'signal' ? Number.POSITIVE_INFINITY : Number(line.split(' ')[1]) + hold,
    released: proc.exited,
  };
}

const EVENT = {
  agent_type: 'claude-code',
  event_id: '0192f3a0-7c1e-7b2a-9d4e-000000000002',
  event_type: 'PostToolUse',
  session_id: '5f0c1d52-8a3e-4b6f-9c1d-2e7a4b8d9f03',
};

const row = (id: string) => ({
  event_id: id,
  payload_json: JSON.stringify({ ...EVENT, event_id: id }),
  ts: new Date().toISOString(),
});
const ids = (n: number) =>
  Array.from(
    { length: n },
    (_, i) => `0192f3a0-7c1e-7b2a-9d4e-0000000001${String(i).padStart(2, '0')}`,
  );
const count = (home: string) => {
  const db = new Database(`${home}/queue.db`);
  try {
    return db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM events_queue').get()?.c;
  } finally {
    db.close();
  }
};

describe('write contention', () => {
  it('hook enqueue waits out a competing write instead of failing with SQLITE_BUSY', async () => {
    const q = openQueue(); // creates the schema
    const { released, releaseAt } = await holdWriteLock(`${tmpHome}/queue.db`, HOOK_HOLD_MS);

    expect(() => q.enqueue(row(EVENT.event_id))).not.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(releaseAt - CLOCK_SLACK_MS);
    q.close();
    await released;
    expect(count(tmpHome)).toBe(1);
  });

  it('survives a lock holder that outlasts one busy timeout (the retry is what makes it pass)', async () => {
    // A hold longer than the 100 ms busy timeout made the first attempt throw and the hook
    // drop its event. The hold exceeds the timeout by construction, so the write cannot have
    // committed before the holder let go.
    const q = openQueue();
    const held = await holdWriteLock(`${tmpHome}/queue.db`, OUTLASTS_ONE_TIMEOUT_MS);
    expect(() => q.enqueue(row(EVENT.event_id))).not.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(held.releaseAt - CLOCK_SLACK_MS);
    await held.released;
    q.close();
    expect(count(tmpHome)).toBe(1);
  });

  it('gives up after the budget, not when the holder lets go, and queues nothing', async () => {
    const q = openQueue();
    const held = await holdWriteLock(`${tmpHome}/queue.db`, 'signal');
    const t0 = performance.now();
    expect(() => q.enqueue(row(EVENT.event_id))).toThrow(/locked/);
    const elapsed = performance.now() - t0;
    // It really retried (one attempt alone gives up after ~100 ms) and it stopped.
    expect(elapsed).toBeGreaterThanOrEqual(ENQUEUE_BUDGET_MS - 50);
    expect(elapsed).toBeLessThan(MAX_HOOK_WAIT_MS);
    held.release();
    await held.released;
    q.close();
    expect(count(tmpHome)).toBe(0);
  });

  it('a batch is all or nothing: a held lock leaves no partial rows, and a later retry queues all of them', async () => {
    const q = openQueue();
    const batch = ids(4).map(row);
    const held = await holdWriteLock(`${tmpHome}/queue.db`, 'signal');
    expect(() => q.enqueueBatch(batch)).toThrow(/locked/);
    held.release();
    await held.released;
    expect(count(tmpHome)).toBe(0);

    q.enqueueBatch(batch);
    q.enqueueBatch(batch); // the same deterministic ids again: a no-op, not duplicates
    q.close();
    expect(count(tmpHome)).toBe(4);
  });

  it('a batch with a failing row rolls the earlier rows back', () => {
    const q = openQueue();
    const bad = {
      ...row('0192f3a0-7c1e-7b2a-9d4e-000000000999'),
      payload_json: Symbol('unbindable') as never,
    };
    expect(() => q.enqueueBatch([row(EVENT.event_id), bad])).toThrow();
    q.close();
    expect(count(tmpHome)).toBe(0);
  });

  it('a batch of 10 under a held lock costs about one budget, not ten', async () => {
    const q = openQueue();
    const held = await holdWriteLock(`${tmpHome}/queue.db`, 'signal');
    const t0 = performance.now();
    expect(() => q.enqueueBatch(ids(10).map(row))).toThrow(/locked/);
    const elapsed = performance.now() - t0;
    held.release();
    await held.released;
    q.close();
    // One event alone costs ~ENQUEUE_BUDGET_MS here; per-event budgets would make this ~10x.
    expect(elapsed).toBeLessThan(MAX_HOOK_WAIT_MS);
    expect(count(tmpHome)).toBe(0);
  });

  it('a batch whose lock is released inside the budget queues every event', async () => {
    const q = openQueue();
    const held = await holdWriteLock(`${tmpHome}/queue.db`, OUTLASTS_ONE_TIMEOUT_MS);
    expect(() => q.enqueueBatch(ids(10).map(row))).not.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(held.releaseAt - CLOCK_SLACK_MS);
    await held.released;
    q.close();
    expect(count(tmpHome)).toBe(10);
  });

  it('the drainer-spawn claim retries a busy lock instead of giving up after one wait', async () => {
    const q = openQueue();
    q.db.exec("UPDATE drain_state SET mode = 'on-demand' WHERE id = 1");
    const held = await holdWriteLock(`${tmpHome}/queue.db`, OUTLASTS_ONE_TIMEOUT_MS);
    // A reader sees 'open' without the lock; the UPDATE then needs it and loses one wait.
    expect(claimWithRetry(q.db)).toBe(true);
    expect(Date.now()).toBeGreaterThanOrEqual(held.releaseAt - CLOCK_SLACK_MS);
    await held.released;
    q.close();
  });

  it('first-contact schema upgrade waits for a held lock', async () => {
    const db = new Database(`${tmpHome}/queue.db`, { create: true });
    db.exec('PRAGMA journal_mode = WAL;');
    db.close(); // an empty database: user_version 0, so openQueue must run the upgrade
    const held = await holdWriteLock(`${tmpHome}/queue.db`, OUTLASTS_ONE_TIMEOUT_MS);
    const q = openQueue();
    expect(Date.now()).toBeGreaterThanOrEqual(held.releaseAt - CLOCK_SLACK_MS);
    await held.released;
    q.enqueue(row(EVENT.event_id));
    q.close();
    expect(count(tmpHome)).toBe(1);
  });

  it('flusher-side writes wait out a competing write instead of throwing', async () => {
    const q = openQueue();
    q.enqueue(row(EVENT.event_id));
    q.close();

    const reader = openQueueReader(`${tmpHome}/queue.db`);
    const { released, releaseAt } = await holdWriteLock(`${tmpHome}/queue.db`, READER_HOLD_MS);

    expect(() => reader.markAttempt([EVENT.event_id])).not.toThrow();
    expect(Date.now()).toBeGreaterThanOrEqual(releaseAt - CLOCK_SLACK_MS);
    reader.close();
    await released;
  });
});

describe('what counts as busy', () => {
  const busy = (code: string, errno: number) =>
    Object.assign(new Error('database is locked'), { code, errno, name: 'SQLiteError' });

  it('retries a non-busy error zero times and throws it at once', () => {
    let calls = 0;
    expect(() =>
      retryBusy(() => {
        calls += 1;
        throw Object.assign(new Error('attempt to write a readonly database'), {
          code: 'SQLITE_READONLY',
        });
      }),
    ).toThrow(/readonly/);
    expect(calls).toBe(1);
  });

  it('does not retry a same-connection SQLITE_LOCKED', () => {
    let calls = 0;
    expect(() =>
      retryBusy(() => {
        calls += 1;
        throw Object.assign(new Error('database table is locked'), { code: 'SQLITE_LOCKED' });
      }),
    ).toThrow(/table is locked/);
    expect(calls).toBe(1);
  });

  it('a closed database is a non-busy failure', () => {
    const q = openQueue();
    q.close();
    let thrown: unknown;
    try {
      q.enqueue(row(EVENT.event_id));
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeDefined();
    expect(isBusy(thrown)).toBe(false);
  });

  it('retries the extended busy codes Bun reports (SQLITE_BUSY_SNAPSHOT and friends)', () => {
    for (const [code, errno] of [
      ['SQLITE_BUSY', 5],
      ['SQLITE_BUSY_RECOVERY', 261],
      ['SQLITE_BUSY_SNAPSHOT', 517],
      ['SQLITE_BUSY_TIMEOUT', 773],
    ] as const) {
      expect(isBusy(busy(code, errno))).toBe(true);
      let calls = 0;
      const out = retryBusy(() => {
        calls += 1;
        if (calls < 3) {
          throw busy(code, errno);
        }
        return 'ok';
      });
      expect(out).toBe('ok');
      expect(calls).toBe(3);
    }
  });

  it('stops retrying at the budget and rethrows the busy error', () => {
    let calls = 0;
    const t0 = performance.now();
    expect(() =>
      retryBusy(() => {
        calls += 1;
        throw busy('SQLITE_BUSY_SNAPSHOT', 517);
      }, 60),
    ).toThrow(/locked/);
    expect(calls).toBeGreaterThan(1);
    expect(performance.now() - t0).toBeLessThan(60 + SLACK_MS);
  });
});
