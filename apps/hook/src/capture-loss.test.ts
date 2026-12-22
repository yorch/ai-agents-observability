import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { newSessionId } from './lib/e2e-harness';
import { readMode, writeMode } from './lib/lease';
import { openQueue } from './lib/queue';
import { openQueueReader, queueFileId } from './lib/queue-reader';
import { corruptQueueFiles, recoverQueue, recoveryLockPath } from './lib/queue-recovery';

// What used to be lost without a trace: payloads over the stdin cap, unusable stdin, and
// everything behind a damaged queue.db. Real `aiot` processes, except where noted.

const CLI = join(import.meta.dir, 'cli.ts');
const RECOVERY = join(import.meta.dir, 'lib', 'queue-recovery.ts');
const PATHS = join(import.meta.dir, 'lib', 'paths.ts');

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aiot-loss-'));
  process.env.AIOT_HOME = home;
});
afterEach(() => {
  rmSync(home, { force: true, recursive: true });
  delete process.env.AIOT_HOME;
});

const db = (): string => join(home, 'queue.db');

async function aiot(
  args: string[],
  stdin: string | string[] = '',
  env: Record<string, string> = {},
): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn([process.execPath, CLI, ...args], {
    // HOME too: the service files the mode is inferred from live there.
    env: { ...process.env, AIOT_HOME: home, HOME: home, ...env },
    stderr: 'pipe',
    stdin: 'pipe',
    stdout: 'pipe',
  });
  try {
    for (const piece of [stdin].flat()) {
      p.stdin.write(piece);
      await p.stdin.flush();
      if (Array.isArray(stdin)) {
        await Bun.sleep(70);
      }
    }
    await p.stdin.end();
  } catch {
    // EPIPE: the hook stopped reading at its cap
  }
  const [out, err] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
  ]);
  return { code: await p.exited, err, out };
}

const toolUse = (response = 'ok'): string =>
  JSON.stringify({
    cwd: '/home/dev/proj',
    hook_event_name: 'PostToolUse',
    session_id: newSessionId(),
    tool_input: { file_path: '/x.png' },
    tool_name: 'Read',
    tool_response: response,
    tool_use_id: 'toolu_01',
  });

function depth(): number {
  const reader = openQueueReader(db());
  try {
    return reader.depth();
  } finally {
    reader.close();
  }
}

const drops = (): string => {
  try {
    return readFileSync(join(home, 'drops.log'), 'utf8');
  } catch {
    return '';
  }
};

/** Overwrite `path`'s first page: what a failing disk or a bad sync leaves. */
const GARBAGE = 'this is not a database '.repeat(500);

describe('hook stdin', () => {
  it('captures a tool result far over 1 MB', async () => {
    const r = await aiot(['hook', 'post-tool-use'], toolUse('x'.repeat(5 * 1024 * 1024)));
    expect(r.code).toBe(0);
    expect(depth()).toBe(1);
    expect(drops()).toBe('');
  });

  it('waits for a payload that keeps arriving for longer than the idle timeout', async () => {
    const payload = toolUse('y'.repeat(400));
    const pieces = payload.match(/[\s\S]{1,40}/g) ?? [];
    expect(pieces.length).toBeGreaterThan(12); // about a second, process start-up included
    await aiot(['hook', 'post-tool-use'], pieces);
    expect(depth()).toBe(1);
  });

  for (const [name, stdin] of [
    ['over the cap', `{"a":"${'z'.repeat(17 * 1024 * 1024)}"}`],
    ['not JSON', '{"truncated": '],
  ] as const) {
    it(`counts a payload that is ${name}`, async () => {
      const r = await aiot(['hook', 'post-tool-use'], stdin);
      expect(r.code).toBe(0);
      expect(drops()).toMatch(/\tCLAUDE_CODE\t1\n$/);
    });
  }

  it('does not count an empty stdin: no event was offered', async () => {
    await aiot(['hook', 'post-tool-use'], '');
    expect(drops()).toBe('');
  });
});

describe('a queue that cannot be opened', () => {
  it('counts the event', async () => {
    mkdirSync(db()); // a directory in its place: not damage, so nothing is moved
    const r = await aiot(['hook', 'post-tool-use'], toolUse());
    expect(r.code).toBe(0);
    expect(drops()).toMatch(/\tCLAUDE_CODE\t1\n$/);
    expect(statSync(db()).isDirectory()).toBe(true);
  });
});

describe('a damaged queue.db', () => {
  it('is moved aside by the next hook, kept, counted, and capture goes on', async () => {
    writeFileSync(db(), GARBAGE);
    writeFileSync(`${db()}-wal`, 'old wal');
    const r = await aiot(['hook', 'post-tool-use'], toolUse());
    expect(r.code).toBe(0);

    expect(depth()).toBe(1);
    const kept = corruptQueueFiles();
    expect(kept.filter((f) => !f.endsWith('-shm'))).toHaveLength(2);
    expect(readFileSync(kept[0] as string, 'utf8')).toBe(GARBAGE);
    // How many events it held is unknown: "at least".
    expect(drops()).toMatch(/\tCLAUDE_CODE\t\+\n$/);

    const status = await aiot(['status']);
    expect(status.out).toContain(kept[0] as string);
  });

  it('is recovered when only its data pages are damaged, keeping the install mode', async () => {
    const queue = openQueue();
    writeMode(queue.db, 'on-demand');
    for (let i = 0; i < 200; i++) {
      queue.enqueue({
        event_id: `e${i}`,
        payload_json: 'p'.repeat(500),
        ts: new Date().toISOString(),
      });
    }
    queue.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    const root = queue.db
      .query<{ name: string; rootpage: number }, []>(
        "SELECT name, rootpage FROM sqlite_master WHERE tbl_name = 'events_queue'",
      )
      .all();
    queue.close();
    const bytes = readFileSync(db());
    for (const { rootpage } of root) {
      bytes.fill(0xff, (rootpage - 1) * 4096, rootpage * 4096);
    }
    writeFileSync(db(), bytes);

    // AIOT_TOKEN unset and no identity: the drainer this may spawn has nothing to do.
    expect((await aiot(['hook', 'post-tool-use'], toolUse())).code).toBe(0);
    expect(depth()).toBe(1);
    expect(corruptQueueFiles().length).toBeGreaterThan(0);
    const reader = openQueueReader(db());
    expect(readMode(reader.db)).toBe('on-demand');
    reader.close();
  });

  it('comes back as resident only where the service files say so', () => {
    writeFileSync(db(), GARBAGE);
    recoverQueue(db(), queueFileId(db()));
    const reader = openQueueReader(db());
    expect(readMode(reader.db)).toBe('on-demand');
    reader.close();
  });

  it('is left alone when another process already replaced it', () => {
    writeFileSync(db(), GARBAGE);
    const seen = queueFileId(db());
    renameSync(db(), join(home, 'moved')); // still on disk, so its inode is not reused
    openQueue().close();
    recoverQueue(db(), seen);
    expect(corruptQueueFiles()).toEqual([]);
  });

  it('survives many hooks meeting it at once: one recovery, no event lost', async () => {
    const HOOKS = 12;
    writeFileSync(db(), GARBAGE);
    // No service files under HOME, so the mode is inferred as on-demand.
    const runs = await Promise.all(
      Array.from({ length: HOOKS }, () => aiot(['hook', 'post-tool-use'], toolUse())),
    );
    expect(runs.map((r) => r.code)).toEqual(Array(HOOKS).fill(0));
    expect(corruptQueueFiles()).toHaveLength(1);
    // Every event is queued, or (a CPU-starved box) counted as dropped; never just gone.
    const counted = drops().match(/\t1\n/g)?.length ?? 0;
    expect(depth() + counted).toBe(HOOKS);
    expect(drops().match(/\t\+\n/g)).toHaveLength(1);
    const reader = openQueueReader(db());
    expect(readMode(reader.db)).toBe('on-demand');
    reader.close();
  }, 30_000);

  it('processes that saw the same damaged file replace it once, keeping the mode', async () => {
    const PROCS = 6;
    // Each child says it is ready, then all start on the same signal.
    const code = `
      import { existsSync, writeFileSync } from 'node:fs';
      import { recoverQueue } from ${JSON.stringify(RECOVERY)};
      const { DB, GO, READY, SEEN } = process.env;
      writeFileSync(READY, '');
      while (!existsSync(GO)) {}
      recoverQueue(DB, SEEN);`;
    for (let round = 1; round <= 4; round++) {
      const old = openQueueReader(db());
      writeMode(old.db, 'on-demand');
      old.close();
      const ready = Array.from({ length: PROCS }, (_, i) => join(home, `ready-${round}-${i}`));
      const go = join(home, `go-${round}`);
      const procs = ready.map((READY) =>
        Bun.spawn([process.execPath, '-e', code], {
          env: {
            ...process.env,
            AIOT_HOME: home,
            DB: db(),
            GO: go,
            HOME: home,
            READY,
            SEEN: String(queueFileId(db())),
          },
        }),
      );
      while (!ready.every((f) => existsSync(f))) {
        await Bun.sleep(5);
      }
      writeFileSync(go, '');
      expect(await Promise.all(procs.map((p) => p.exited))).toEqual(Array(PROCS).fill(0));
      expect(corruptQueueFiles().filter((f) => /\d$/.test(f))).toHaveLength(round);
      const reader = openQueueReader(db());
      expect(readMode(reader.db)).toBe('on-demand');
      reader.close();
    }
  }, 30_000);

  it('waits a bounded time for a recovery that hangs, and not at all for one that died', () => {
    writeFileSync(db(), GARBAGE);
    const holder = new Database(recoveryLockPath(db()), { create: true });
    holder.exec('BEGIN EXCLUSIVE');
    const seen = queueFileId(db());
    const began = performance.now();
    expect(() => recoverQueue(db(), seen, { waitMs: 200 })).toThrow(/locked/);
    expect(performance.now() - began).toBeLessThan(2_000);
    expect(readFileSync(db(), 'utf8')).toBe(GARBAGE);
    holder.close(); // what the OS does to a dead process's lock; the file itself stays
    recoverQueue(db(), seen, { waitMs: 200 });
    expect(corruptQueueFiles()).toHaveLength(1);
    expect(depth()).toBe(0);
  });

  it('is reported by status, which changes nothing', async () => {
    writeFileSync(db(), GARBAGE);
    const r = await aiot(['status']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/queue depth: +UNREADABLE/);
    expect(r.out).toContain('is damaged');
    expect(readFileSync(db(), 'utf8')).toBe(GARBAGE);
    expect(corruptQueueFiles()).toEqual([]);
  });

  it('is recovered by a drain', async () => {
    writeFileSync(db(), GARBAGE);
    await aiot(['drain']);
    expect(corruptQueueFiles().length).toBeGreaterThan(0);
    expect(depth()).toBe(0);
  });

  it('is removed, kept copies included, by purge-local', async () => {
    writeFileSync(db(), GARBAGE);
    await aiot(['hook', 'post-tool-use'], toolUse());
    expect(corruptQueueFiles().length).toBeGreaterThan(0);
    await aiot(['purge-local', '--yes']);
    expect(corruptQueueFiles()).toEqual([]);
    expect(existsSync(recoveryLockPath(db()))).toBe(false);
  });
});

describe('a command that crashes', () => {
  it('says why, except a hook, which exits 0 in silence', async () => {
    const config = join(home, 'config.json');
    writeFileSync(config, '{not json');
    const purge = await aiot(['purge-local'], '', { AIOT_CONFIG: config });
    expect(purge.code).toBe(1);
    expect(purge.err).toContain(`aiot purge-local: Cannot read CLI config at ${config}`);
    const hook = await aiot(['hook', 'stop', '--agent', 'claude-code'], '{}');
    expect(hook.code).toBe(0);
    expect(hook.err).toBe('');
  });
});

describe('the telemetry home', () => {
  const mode = (path: string): number => statSync(path).mode & 0o777;

  for (const command of ['pause', 'drain'] as const) {
    it(`is owner-only when \`aiot ${command}\` creates it`, async () => {
      const fresh = join(home, 'nested', '.aiot');
      await aiot([command], '', { AIOT_HOME: fresh });
      expect(mode(fresh)).toBe(0o700);
      if (command === 'drain') {
        expect(mode(join(fresh, 'queue.db'))).toBe(0o600);
      }
    });
  }

  it('is narrowed when it is the default one and an earlier version made it 0755', async () => {
    const dir = join(home, '.aiot');
    mkdirSync(dir);
    chmodSync(dir, 0o755);
    const env: Record<string, string | undefined> = { ...process.env, HOME: home };
    delete env.AIOT_HOME;
    const run = Bun.spawnSync(
      [process.execPath, '-e', `(await import(${JSON.stringify(PATHS)})).ensureTelemetryHome()`],
      { env },
    );
    expect(run.exitCode).toBe(0);
    expect(mode(dir)).toBe(0o700);
  });
});
