import { Database } from 'bun:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { claudeCodeAdapter } from './adapters/claude-code';
import { runHook } from './hook-entry';
import { newSessionId } from './lib/e2e-harness';
import { queuePath } from './lib/paths';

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

async function preToolUse(i: number): Promise<void> {
  const restore = stubStdin(
    JSON.stringify({
      cwd: '/home/dev/proj',
      hook_event_name: 'PreToolUse',
      session_id: newSessionId(),
      tool_input: { command: `ls ${i}` },
      tool_name: 'Bash',
      tool_use_id: `toolu_0${i}`,
    }),
  );
  try {
    await runHook('pre-tool-use', { quiet: true }, claudeCodeAdapter);
  } finally {
    restore();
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
  it('counts a dropped event, then reports it once on the next hook that queues', async () => {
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

    await preToolUse(3); // lock free: queues itself and reports the two drops
    const reports = rows('HookEventsDropped').map((r) => JSON.parse(r.payload_json));
    expect(reports).toHaveLength(1);
    expect(reports[0].agent_type).toBe('CLAUDE_CODE');
    expect(reports[0].metadata.dropped_events).toBe(2);
    expect(reports[0].metadata.dropped_by_agent).toEqual({ CLAUDE_CODE: 2 });
    expect(existsSync(dropsFile())).toBe(false);

    await preToolUse(4); // nothing left to report: no second event
    expect(rows('HookEventsDropped')).toHaveLength(1);
  }, 30_000);
});
