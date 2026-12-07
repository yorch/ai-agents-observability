import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  dropReportEvent,
  finishDrops,
  hasPendingDrops,
  recordDrop,
  restoreDrops,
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

  it('stops growing the file past its cap', () => {
    writeFileSync(join(home, 'drops.log'), 'x'.repeat(1024 * 1024));
    recordDrop('CODEX', 1);
    expect(readFileSync(join(home, 'drops.log'), 'utf8').length).toBe(1024 * 1024);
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

  it('hands the counter to exactly one of several concurrent takers', async () => {
    for (let i = 0; i < 20; i++) {
      recordDrop('AGENT', 1);
    }
    const START = Date.now() + 1500; // every taker spins to the same instant, then takes
    const script = `import { takeDrops } from ${JSON.stringify(MODULE)};
      while (Date.now() < ${START}) {}
      console.log(takeDrops()?.count ?? 0);`;
    const results = (await Promise.all(Array.from({ length: 8 }, () => child(script)))).map(Number);
    expect(results.filter((n) => n > 0)).toEqual([20]);
    expect(results.filter((n) => n === 0).length).toBe(7);
  }, 60_000);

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
