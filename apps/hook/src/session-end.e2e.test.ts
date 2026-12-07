import { describe, expect, it } from 'bun:test';

import { SKIP_E2E } from './lib/e2e-harness';
import {
  count,
  eventType,
  finish,
  registerSessionEndE2e,
  sessionEndPayload,
  setup,
  spawnHook,
} from './lib/session-end-e2e-fixture';

// A SessionEnd on a big COLD transcript, as real processes against the compiled
// binary. The cases that depend on CPU/lock contention and wall-clock bounds live in
// session-end.contention.e2e.ts (`bun run test:contention`); this file keeps the
// correctness case that does not.

const maybe = SKIP_E2E ? describe.skip : describe;

registerSessionEndE2e();

maybe('SessionEnd with a large cold transcript, compiled binary', () => {
  it('two SessionEnds at once count every turn once', async () => {
    const s = setup(2_000);
    const pair = [
      spawnHook(s, 'session-end', sessionEndPayload(s)),
      spawnHook(s, 'session-end', sessionEndPayload(s)),
    ];
    await Promise.all(pair.map((p) => p.exited));
    await finish(s, 2_000);
    expect(
      count(s.m, `${eventType('Stop')} AND json_extract(payload_json, '$.llm') IS NOT NULL`),
    ).toBe(2_000);
    const ids = s.m.db(
      (db) =>
        (
          db
            .query(
              "SELECT count(DISTINCT event_id) AS c FROM events_queue WHERE json_extract(payload_json, '$.llm') IS NOT NULL",
            )
            .get() as { c: number }
        ).c,
    );
    expect(ids).toBe(2_000);
  }, 120_000);
});
