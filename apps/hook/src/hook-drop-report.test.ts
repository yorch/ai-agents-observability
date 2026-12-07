import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claudeCodeAdapter } from './adapters/claude-code';
import * as realDrops from './lib/drop-counter';
import { newSessionId } from './lib/e2e-harness';
import { queuePath, shipQueueDir } from './lib/paths';

// Observe WHEN the report takes the drop file: a spy around the real takeDrops. hook-entry is
// imported after the mock so it binds to the spy.
let onTake: (() => void) | null = null;
const real = { ...realDrops }; // a snapshot: the namespace itself is replaced by the mock
mock.module('./lib/drop-counter', () => ({
  ...real,
  takeDrops: () => {
    onTake?.();
    return real.takeDrops();
  },
}));
const { runHook } = await import('./hook-entry');

// A hook that drops an event leaves a durable count, and the next hook that gets a write
// through reports it as ONE HookEventsDropped event. Real runHook, real SQLite, real lock.

let home: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'aiot-drop-report-'));
  process.env.AIOT_HOME = home;
});
afterEach(() => {
  rmSync(home, { force: true, recursive: true });
  delete process.env.AIOT_HOME;
});

function stubStdin(payload: string): () => void {
  const original = Bun.stdin.stream.bind(Bun.stdin);
  Bun.stdin.stream = () =>
    new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(payload) as Uint8Array<ArrayBuffer>);
        controller.close();
      },
    });
  return () => {
    Bun.stdin.stream = original;
  };
}

async function hook(kind: string, payload: Record<string, unknown>): Promise<void> {
  const restore = stubStdin(JSON.stringify({ cwd: '/home/dev/proj', ...payload }));
  try {
    await runHook(kind, { quiet: true }, claudeCodeAdapter);
  } finally {
    restore();
  }
}

async function preToolUse(i: number): Promise<void> {
  await hook('pre-tool-use', {
    hook_event_name: 'PreToolUse',
    session_id: newSessionId(),
    tool_input: { command: `ls ${i}` },
    tool_name: 'Bash',
    tool_use_id: `toolu_0${i}`,
  });
}

const sessionStart = () =>
  hook('session-start', { hook_event_name: 'SessionStart', session_id: newSessionId() });

/** A Stop whose transcript has `turns` assistant turns: its events are cursor-protected. */
async function stopWithTurns(turns: number): Promise<void> {
  const transcript = join(home, 'transcript.jsonl');
  const sessionId = newSessionId();
  const lines = Array.from({ length: turns }, (_, i) =>
    JSON.stringify({
      cwd: '/home/dev/proj',
      message: {
        content: [{ text: 'ok', type: 'text' }],
        model: 'claude-opus-4-5-20251101',
        role: 'assistant',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      sessionId,
      timestamp: `2026-01-01T00:00:0${i}.000Z`,
      type: 'assistant',
      uuid: `00000000-0000-4000-8000-00000000000${i}`,
    }),
  );
  writeFileSync(transcript, `${lines.join('\n')}\n`);
  await hook('stop', {
    hook_event_name: 'Stop',
    session_id: sessionId,
    transcript_path: transcript,
  });
}

async function whileLocked(fn: () => Promise<void>): Promise<void> {
  const holder = new Database(queuePath());
  holder.exec('BEGIN IMMEDIATE'); // the write lock, held past the hook's retry budget
  try {
    await fn();
  } finally {
    holder.exec('COMMIT');
    holder.close();
  }
}

const rows = (type: string) => {
  const db = new Database(queuePath(), { readonly: true });
  try {
    return db
      .query(
        "SELECT payload_json FROM events_queue WHERE json_extract(payload_json,'$.event_type') = ?",
      )
      .all(type) as Array<{ payload_json: string }>;
  } finally {
    db.close();
  }
};
const dropsFile = () => join(home, 'drops.log');

describe('drop report', () => {
  it('counts a dropped tool event, then reports it once on the next hook that queues', async () => {
    await preToolUse(0); // creates the queue; nothing to report
    expect(rows('HookEventsDropped')).toHaveLength(0);
    expect(existsSync(dropsFile())).toBe(false);

    const holder = new Database(queuePath());
    holder.exec('BEGIN IMMEDIATE'); // the write lock, held past the hook's retry budget
    try {
      await preToolUse(1);
      await preToolUse(2);
    } finally {
      holder.exec('COMMIT');
      holder.close();
    }
    expect(existsSync(dropsFile())).toBe(true);
    expect(rows('PreToolUse')).toHaveLength(1);

    await sessionStart(); // lock free: queues itself and reports the two drops
    const reports = rows('HookEventsDropped').map((r) => JSON.parse(r.payload_json));
    expect(reports).toHaveLength(1);
    expect(reports[0].agent_type).toBe('CLAUDE_CODE');
    expect(reports[0].metadata.dropped_events).toBe(2);
    expect(reports[0].metadata.dropped_by_agent).toEqual({ CLAUDE_CODE: 2 });
    expect(existsSync(dropsFile())).toBe(false);

    await sessionStart(); // nothing left to report: no second event
    expect(rows('HookEventsDropped')).toHaveLength(1);
  }, 30_000);

  it('a contended Stop with a cursor-protected transcript records nothing', async () => {
    await preToolUse(0); // creates the queue
    await whileLocked(() => stopWithTurns(3));
    expect(existsSync(dropsFile())).toBe(false); // delayed, not lost: the next Stop re-reads
  }, 30_000);

  it('a contended tool event records exactly its events', async () => {
    await preToolUse(0);
    await whileLocked(() => preToolUse(1));
    expect(readFileSync(dropsFile(), 'utf8').trim().split('\t')[2]).toBe('1');
  }, 30_000);

  it('a tool-lifecycle hook never reads or takes the drop file, even with drops pending', async () => {
    await preToolUse(0);
    await whileLocked(() => preToolUse(1));
    expect(existsSync(dropsFile())).toBe(true);
    await preToolUse(2); // lock free, enqueue succeeds, drops pending: must leave them alone
    expect(rows('HookEventsDropped')).toHaveLength(0);
    expect(existsSync(dropsFile())).toBe(true);
    expect(readdirSync(home).filter((f) => f.includes('.taken.'))).toEqual([]);
  }, 30_000);

  it('reports after the ship marker, tail and drainer spawn, never before', async () => {
    // Order is observed through the filesystem: when takeDrops runs (the rename), the ship
    // marker must already exist. A SessionEnd on a transcript writes a marker.
    await preToolUse(0);
    await whileLocked(() => preToolUse(1));
    const sid = newSessionId();
    const transcript = join(home, 't.jsonl');
    writeFileSync(transcript, '');
    const seen: { marker: boolean | null } = { marker: null };
    onTake = () => {
      seen.marker = existsSync(shipQueueDir()) && readdirSync(shipQueueDir()).length > 0;
    };
    try {
      await hook('session-end', {
        hook_event_name: 'SessionEnd',
        session_id: sid,
        transcript_path: transcript,
      });
    } finally {
      onTake = null;
    }
    expect(seen.marker).toBe(true);
    expect(rows('HookEventsDropped')).toHaveLength(1);
  }, 30_000);
});
