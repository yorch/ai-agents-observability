import { Database } from 'bun:sqlite';
import { describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { newSessionId, SKIP_E2E, until } from './lib/e2e-harness';
import {
  count,
  cursor,
  DURABLE_WITHIN_MS,
  durableAfter,
  eventType,
  finish,
  logLines,
  MAX_TOOL_HOOKS,
  marker,
  registerSessionEndE2e,
  sessionEndPayload,
  setup,
  spawnHook,
  TOOL_GAP_MS,
  TURNS,
} from './lib/session-end-e2e-fixture';

/**
 * The contention cases of the SessionEnd e2e: they assert wall-clock bounds or lose events
 * only when the machine is starved, so on a small shared box they are slow and can flake.
 * Run on their own with `bun run --cwd apps/hook test:contention`; the default `test` does
 * not discover this file (no `.test.` in its name). No assertion differs from the one it had
 * in session-end.e2e.test.ts. See apps/hook/AGENTS.md.
 */
const maybe = SKIP_E2E ? describe.skip : describe;

registerSessionEndE2e();

maybe('SessionEnd with a large cold transcript under contention, compiled binary', () => {
  /** One SessionEnd on a cold transcript with tool hooks of other sessions arriving throughout. */
  async function scenario() {
    const s = setup();
    const other = (i: number) =>
      JSON.stringify({
        cwd: '/home/dev/other',
        hook_event_name: 'PreToolUse',
        session_id: newSessionId(),
        tool_input: { command: `ls ${i}` },
        tool_name: 'Bash',
        tool_use_id: `toolu_01A09q90qw90lq9${String(i).padStart(6, '0')}`,
      });
    const end = spawnHook(s, 'session-end', sessionEndPayload(s));
    const tools: Array<ReturnType<typeof spawnHook>> = [];
    await until(() => count(s.m, eventType('SessionEnd')) === 1, 20_000, 'SessionEnd queued');
    let ended = false;
    end.exited.then(() => {
      ended = true;
    });
    for (let i = 0; !ended && i < MAX_TOOL_HOOKS; i++) {
      tools.push(spawnHook(s, 'pre-tool-use', other(i)));
      await Bun.sleep(TOOL_GAP_MS);
    }
    await Promise.all([end.exited, ...tools.map((t) => t.exited)]);
    return { lost: tools.length - count(s.m, eventType('PreToolUse')), s, tools: tools.length };
  }

  it('does not make concurrent hooks of other sessions fail, and the turns all arrive', async () => {
    // A box that is busy with other work can starve ANY writer past its 100 ms busy
    // timeout (a control run with a one-turn transcript loses events too), so a run
    // that loses one is repeated once. Holding the lock for a whole 10,000-row
    // transaction loses events in EVERY run (mutation: 8 of 8), so this still fails it.
    let run = await scenario();
    if (run.lost > 0) {
      run = await scenario();
    }
    const { s } = run;
    expect(run.tools).toBeGreaterThan(10); // the tool hooks really overlapped the tail
    expect(run.lost).toBe(0); // none dropped for a locked database
    expect(logLines(s.m, 'enqueue_failed')).toBe(0);
    // The tail yields to the tool hooks rather than failing them; whatever it did not get
    // to stays behind its cursor, and the next SessionEnd/Stop/import reads the rest.
    expect(cursor(s)?.turns ?? 0).toBeLessThanOrEqual(count(s.m, eventType('Stop')));
    await finish(s);
    expect(count(s.m, eventType('Stop'))).toBe(TURNS);
  }, 180_000);

  it('another process holding the write lock for 400 ms mid-tail does not push the hook past its kill', async () => {
    // The tail's own pause is a multiple of how long a chunk took, and a chunk that waited
    // for someone else's lock took 400 ms: an uncapped 3x pause slept past 1.5 s, after the
    // marker but before the drainer spawn. The pause is capped (20 ms, and at the deadline).
    const s = setup();
    const t0 = performance.now();
    const p = spawnHook(s, 'session-end', sessionEndPayload(s));
    expect(await durableAfter(s, t0)).toBeLessThan(DURABLE_WITHIN_MS);
    await Bun.sleep(Math.max(0, 150 - (performance.now() - t0)));
    const holder = new Database(join(s.m.aiotHome, 'queue.db'));
    try {
      holder.exec('PRAGMA busy_timeout = 5000');
      holder.exec('BEGIN IMMEDIATE');
      await Bun.sleep(400);
      holder.exec('COMMIT');
    } finally {
      holder.close();
    }
    await p.exited;
    const elapsed = performance.now() - t0;

    expect(count(s.m, eventType('SessionEnd'))).toBe(1);
    expect(existsSync(marker(s))).toBe(true);
    // The tail's 700 ms budget plus start-up and a final pause, comfortably inside 1.5 s.
    expect(elapsed).toBeLessThan(1_300);
  }, 60_000);

  // Claude Code kills a SessionEnd hook at its deadline (1.5 s by default). Killed mid-tail,
  // with thousands of rows of a cold transcript still to go, the hook must already have left
  // its SessionEnd row and its ship marker. The kill is timed from the moment the hook is
  // PROVABLY past them (row and marker on disk), not from the spawn: a fixed offset from the
  // spawn raced the compiled binary's own start-up, which took 140-260 ms on a loaded box
  // (measured), so a 150 ms kill landed before the hook had queued anything.
  for (const killAfterMarkerMs of [50, 150]) {
    it(`a hook killed ${killAfterMarkerMs} ms after its SessionEnd row and marker leaves a cursor that never runs ahead; reruns finish with no duplicates`, async () => {
      const s = setup();
      const t0 = performance.now();
      const p = spawnHook(s, 'session-end', sessionEndPayload(s));
      // The row and marker must be durable promptly, not merely eventually.
      expect(await durableAfter(s, t0)).toBeLessThan(DURABLE_WITHIN_MS);
      await Bun.sleep(killAfterMarkerMs);
      p.kill('SIGKILL');
      await p.exited;

      expect(count(s.m, eventType('SessionEnd'))).toBe(1);
      expect(existsSync(marker(s))).toBe(true);
      // Killed mid-tail, not after it: the rest is still to come.
      expect(count(s.m, eventType('Stop'))).toBeLessThan(TURNS);
      // The cursor never runs ahead of what is queued.
      expect(cursor(s)?.turns ?? 0).toBeLessThanOrEqual(count(s.m, eventType('Stop')));

      await finish(s);
      expect(count(s.m, eventType('Stop'))).toBe(TURNS); // the rest, no duplicates
    }, 180_000);
  }
});
