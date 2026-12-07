// Shared by session-end.e2e.test.ts and session-end.contention.e2e.ts (see apps/hook/AGENTS.md).
import { afterEach, beforeAll, expect } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  aiot,
  buildBinary,
  hookPayload,
  type Machine,
  makeMachine,
  makeRepo,
  newSessionId,
  SKIP_E2E,
  until,
  writeTranscript,
} from './e2e-harness';

// A SessionEnd on a big COLD transcript, as real processes against the compiled
// binary. What it must never do: hold the queue's write lock long enough to make a
// concurrent hook of another session fail (the busy timeout is 100 ms), or leave a
// killed hook without its SessionEnd row and ship marker.

export const TURNS = 10_000;
// Tool hooks of OTHER sessions arrive, one every 10 ms, for as long as the SessionEnd runs.
// (Dozens in the same few ms starve the machine itself: a control run with a one-turn
// transcript loses events at that rate too, and so does any run on a loaded box.)
export const MAX_TOOL_HOOKS = 150;
export const TOOL_GAP_MS = 10;

/** Call once at the top level of a test file: builds the binary, kills hooks a test left running. */
export function registerSessionEndE2e(): void {
  beforeAll(() => {
    if (!SKIP_E2E) {
      buildBinary();
    }
  }, 180_000);
  afterEach(() => {
    for (const p of procs.splice(0)) {
      try {
        p.kill('SIGKILL');
      } catch {
        // gone
      }
    }
  });
}

const procs: Array<{ kill(sig?: number | NodeJS.Signals): void }> = [];

export type Setup = { m: Machine; sessionId: string; transcript: string; cwd: string };

export function setup(turns = TURNS): Setup {
  const m = makeMachine();
  const sessionId = newSessionId();
  const cwd = makeRepo(m);
  const transcript = join(m.home, '.claude', 'projects', 'widgets', `${sessionId}.jsonl`);
  writeTranscript(transcript, sessionId, cwd, turns);
  return { cwd, m, sessionId, transcript };
}

export function spawnHook(s: Setup, kind: string, stdin: string) {
  const p = Bun.spawn([s.m.aiot, 'hook', kind], {
    env: s.m.env,
    stderr: 'ignore',
    stdin: Buffer.from(stdin),
    stdout: 'ignore',
  });
  procs.push(p);
  return p;
}

export const sessionEndPayload = (s: Setup) =>
  hookPayload('SessionEnd', s.sessionId, s.transcript, s.cwd);

/** Rerun the SessionEnd until its cursor reaches the end: each run has a ~0.7 s budget. */
export async function finish(s: Setup, turns = TURNS): Promise<void> {
  for (let run = 0; run < 10 && cursor(s)?.turns !== turns; run++) {
    const r = await aiot(s.m, ['hook', 'session-end'], { stdin: sessionEndPayload(s) });
    expect(r.code).toBe(0);
  }
  expect(cursor(s)?.turns).toBe(turns);
}

/**
 * Bound on the time from spawn to the SessionEnd row AND the ship marker being durable.
 * Timing the kill from "row and marker exist" makes asserting that they exist
 * tautological, so this is what still fails if the hook stops writing them promptly.
 *
 * It is deliberately TIGHT. A healthy hook takes about 100-150 ms here (compiled-binary
 * start-up, one transaction, one marker write; 90-260 ms of start-up on a loaded box), and
 * the whole tail is capped at 700 ms IN TOTAL from the hook's start, not 700 ms per chunk.
 * So the regression this exists for (the tail, or a retry wait, moved in front of the
 * SessionEnd row) shows up as only ~0.6-0.7 s, and a looser bound let it through: with the
 * tail in front of the row the time was 617 ms and a 5 s bound passed. 650 ms is the largest
 * round value that still fails when the row is written behind a 600 ms delay (measured by
 * putting such a delay in front of the enqueue), at about 5x the healthy time.
 */
export const DURABLE_WITHIN_MS = 650;

/** Wait for the SessionEnd row and marker; return how long after `t0` they were both there. */
export async function durableAfter(s: Setup, t0: number): Promise<number> {
  await until(
    () => count(s.m, eventType('SessionEnd')) === 1 && existsSync(marker(s)),
    20_000,
    'SessionEnd row and marker',
  );
  return performance.now() - t0;
}

export const count = (m: Machine, where: string): number => {
  try {
    return m.db(
      (db) =>
        (db.query(`SELECT count(*) AS c FROM events_queue WHERE ${where}`).get() as { c: number })
          .c,
    );
  } catch {
    return 0; // queue.db not created yet
  }
};
export const eventType = (t: string) => `json_extract(payload_json, '$.event_type') = '${t}'`;
export const marker = (s: Setup) => join(s.m.aiotHome, 'ship-queue', `${s.sessionId}.json`);
export const cursor = (s: Setup) => {
  const p = join(s.m.aiotHome, 'agent-state', 'claude-code', `${s.sessionId}.json`);
  return existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as { turns: number }) : null;
};
export const logLines = (m: Machine, needle: string): number => {
  try {
    return readFileSync(join(m.aiotHome, 'hook.log'), 'utf8')
      .split('\n')
      .filter((l) => l.includes(needle)).length;
  } catch {
    return 0;
  }
};
