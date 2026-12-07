import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  dropReportEvent,
  finishDrops,
  hasPendingDrops,
  purgeDrops,
  recordDrop,
  restoreDrops,
  sweepOrphanedDrops,
  takeDrops,
} from './drop-counter';

// The durable drop counter (apps/hook/AGENTS.md "drop counter"). It must survive concurrent
// hooks, hand its contents to exactly one taker, and never throw.

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aiot-drops-'));
  process.env.AIOT_HOME = home;
});
afterEach(() => {
  rmSync(home, { force: true, recursive: true });
  delete process.env.AIOT_HOME;
});

const MODULE = join(import.meta.dir, 'drop-counter.ts');

async function child(script: string): Promise<string> {
  const p = Bun.spawn(['bun', '-e', script], {
    env: { ...process.env, AIOT_HOME: home },
    stderr: 'inherit',
    stdout: 'pipe',
  });
  const out = await new Response(p.stdout).text();
  await p.exited;
  return out.trim();
}

describe('drop counter', () => {
  it('has nothing pending until a drop is recorded', () => {
    expect(hasPendingDrops()).toBe(false);
    expect(takeDrops()).toBeNull();
    recordDrop('CLAUDE_CODE', 3, new Date('2026-01-01T00:00:00Z'));
    expect(hasPendingDrops()).toBe(true);
  });

  it('sums events and reports the first and last timestamp and the agents', () => {
    recordDrop('CLAUDE_CODE', 1, new Date('2026-01-01T00:00:02Z'));
    recordDrop('CODEX', 4, new Date('2026-01-01T00:00:01Z'));
    recordDrop('CLAUDE_CODE', 2, new Date('2026-01-01T00:00:03Z'));
    const report = takeDrops();
    expect(report?.count).toBe(7);
    expect(report?.firstAt).toBe('2026-01-01T00:00:01.000Z');
    expect(report?.lastAt).toBe('2026-01-01T00:00:03.000Z');
    expect(report?.byAgent).toEqual({ CLAUDE_CODE: 3, CODEX: 4 });
    expect(hasPendingDrops()).toBe(false); // taken
    if (report) {
      finishDrops(report);
    }
    expect(readdirSync(home).filter((f) => f.startsWith('drops.log'))).toEqual([]);
  });

  it('skips torn or foreign lines instead of failing', () => {
    writeFileSync(
      join(home, 'drops.log'),
      'garbage\n2026-01-01T00:00:00.000Z\tCODEX\t2\n\t\t\nx\ty\tz\n',
    );
    expect(takeDrops()?.count).toBe(2);
  });

  it('restoreDrops puts the taken lines back for the next hook', () => {
    recordDrop('CODEX', 5);
    const report = takeDrops();
    expect(report).not.toBeNull();
    restoreDrops(report as NonNullable<typeof report>);
    expect(readdirSync(home).filter((f) => f.includes('.taken.'))).toEqual([]);
    expect(takeDrops()?.count).toBe(5);
  });

  it('never throws when the home cannot be written', () => {
    const blocker = join(home, 'blocker');
    writeFileSync(blocker, 'a file, not a directory');
    process.env.AIOT_HOME = join(blocker, 'nested');
    expect(() => recordDrop('CODEX', 1)).not.toThrow();
    expect(hasPendingDrops()).toBe(false);
    expect(takeDrops()).toBeNull();
  });

  it('keeps every line when many processes record at once', async () => {
    const WRITERS = 8;
    const PER = 40;
    const script = `import { recordDrop } from ${JSON.stringify(MODULE)};
      for (let i = 0; i < ${PER}; i++) recordDrop('AGENT', 1);`;
    await Promise.all(Array.from({ length: WRITERS }, () => child(script)));
    const lines = readFileSync(join(home, 'drops.log'), 'utf8').split('\n').filter(Boolean);
    expect(lines.length).toBe(WRITERS * PER);
    expect(takeDrops()?.count).toBe(WRITERS * PER);
  }, 60_000);

  // Conservation under overlap. A taker that reads then unlinks (not an atomic rename) loses
  // every line a writer appends in between; process start-up skew hides that from a test that
  // takes ONCE, so writers and takers here run concurrently for a fixed window and the
  // lines must add up: nothing double-counted, and at most ~1% lost.
  it('conserves counts with writers and takers overlapping', async () => {
    const WRITERS = 4;
    const PER = 3000;
    const TAKERS = 6;
    const START = Date.now() + 1500;
    const END = START + 2500;
    const writer = `import { recordDrop } from ${JSON.stringify(MODULE)};
      while (Date.now() < ${START}) {}
      for (let i = 0; i < ${PER}; i++) recordDrop('A', 1);`;
    const taker = `import { takeDrops, finishDrops } from ${JSON.stringify(MODULE)};
      while (Date.now() < ${START}) {}
      let sum = 0;
      while (Date.now() < ${END}) { const r = takeDrops(); if (r) { sum += r.count; finishDrops(r); } }
      console.log(sum);`;
    const outs = await Promise.all([
      ...Array.from({ length: WRITERS }, () => child(writer)),
      ...Array.from({ length: TAKERS }, () => child(taker)),
    ]);
    const taken = outs.slice(WRITERS).reduce((a, o) => a + Number(o), 0);
    let remaining = 0;
    const left = takeDrops();
    if (left) {
      remaining = left.count;
      finishDrops(left);
    }
    const recorded = WRITERS * PER;
    expect(taken + remaining).toBeLessThanOrEqual(recorded); // never double-counted
    expect(taken + remaining).toBeGreaterThanOrEqual(recorded * 0.99); // bounded loss
  }, 60_000);

  it('flags saturation instead of silently stopping, and stays bounded', () => {
    writeFileSync(join(home, 'drops.log'), `${'x'.repeat(1024 * 1024 - 1)}\n`);
    for (let i = 0; i < 500; i++) {
      recordDrop('CODEX', 1);
    }
    const size = readFileSync(join(home, 'drops.log')).length;
    expect(size).toBeGreaterThan(1024 * 1024);
    expect(size).toBeLessThanOrEqual(1024 * 1024 + 4096 + 100);
    writeFileSync(
      join(home, 'drops.log'),
      `2026-01-01T00:00:00.000Z\tCODEX\t3\n2026-01-01T00:00:01.000Z\tCODEX\t+\n`,
    );
    const report = takeDrops();
    expect(report?.saturated).toBe(true);
    expect(report?.count).toBe(3);
    expect(
      dropReportEvent({ agent_type: 'CODEX', session_id: 'x' } as never, report as never).metadata,
    ).toMatchObject({ dropped_events: 3, saturated: true });
  });

  it('restoreDrops never grows the file past the cap and marks the overflow', () => {
    const line = '2026-01-01T00:00:00.000Z\tCODEX\t1\n';
    writeFileSync(join(home, 'drops.log'), line.repeat(100));
    const report = takeDrops();
    expect(report?.count).toBe(100);
    // A competing writer refills the file to the brim before the restore.
    writeFileSync(join(home, 'drops.log'), 'y'.repeat(1024 * 1024 - 1000));
    restoreDrops(report as NonNullable<typeof report>);
    expect(readFileSync(join(home, 'drops.log')).length).toBeLessThanOrEqual(1024 * 1024);
    expect(takeDrops()?.saturated).toBe(true);
  });

  it('adopts an orphaned .taken file once it is old, and leaves a fresh one alone', () => {
    const line = '2026-01-01T00:00:00.000Z\tCODEX\t4\n';
    const old = join(home, 'drops.log.taken.1.aaaa');
    const fresh = join(home, 'drops.log.taken.2.bbbb');
    writeFileSync(old, line);
    writeFileSync(fresh, line);
    const past = new Date(Date.now() - 5 * 60_000);
    utimesSync(old, past, past);
    expect(sweepOrphanedDrops()).toBe(1);
    expect(existsSync(old)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
    expect(takeDrops()?.count).toBe(4);
  });

  it('purgeDrops removes drops.log and every taken file', () => {
    recordDrop('CODEX', 1);
    writeFileSync(join(home, 'drops.log.taken.1.aaaa'), 'x');
    writeFileSync(join(home, 'keep.txt'), 'x');
    purgeDrops();
    expect(readdirSync(home)).toEqual(['keep.txt']);
  });

  it('builds one event of the new type, with an id that depends only on the taken lines', () => {
    recordDrop('CODEX', 2, new Date('2026-01-01T00:00:00Z'));
    const report = takeDrops();
    expect(report).not.toBeNull();
    const base = {
      agent_type: 'CODEX',
      client: { os: 'linux' },
      event_type: 'Stop',
      session_context: { cwd: '/x' },
      session_id: '01906a44-0000-7000-8000-000000000000',
      user_id_claim: 'u',
    } as never;
    const a = dropReportEvent(base, report as NonNullable<typeof report>);
    const b = dropReportEvent(base, report as NonNullable<typeof report>, new Date(0));
    expect(a.event_type).toBe('HookEventsDropped');
    expect(a.agent_type).toBe('CODEX');
    expect(a.metadata).toEqual({
      dropped_by_agent: { CODEX: 2 },
      dropped_events: 2,
      first_dropped_at: '2026-01-01T00:00:00.000Z',
      last_dropped_at: '2026-01-01T00:00:00.000Z',
    });
    expect(a.event_id).toBe(b.event_id);
    expect(existsSync(join(home, 'drops.log'))).toBe(false);
  });
});
