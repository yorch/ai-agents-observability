# Adversarial review: 9d661c4 `fix(hook): retry a hook enqueue that lost the write lock, ...`

Reviewer scope: `apps/hook/src/lib/queue.ts` (`retryBusy`/`isBusy`), its only caller
`apps/hook/src/hook-entry.ts`, `apps/hook/src/lib/queue-busy.test.ts`, and the rewritten
kill tests in `apps/hook/src/session-end.e2e.test.ts`. Read against `apps/hook/AGENTS.md`
(always exit 0, hot path stays tiny, p99 < 15 ms cold-start budget).

Environment for every measurement below: Bun 1.4.4, SQLite 3.53.4, Linux x64, 4 vCPU sandbox.
PoC scripts live outside the repo, in the reviewer's scratchpad, and are reproduced inline
where they matter.

**Verdict: SHIP WITH FIXES.** The retry is correct and rollback-safe, and it costs nothing
when there is no contention. Two problems block the merge. The latency bound is per event,
not per hook, so a Stop that carries N turns can now block for N x 600 ms. And the existing
"commit the cursor on a partial enqueue" policy can now turn a recoverable all-fail into
permanent loss of a turn's token usage. Both have small, local fixes.

---

## What holds up (verified, no action)

| Claim | Evidence |
|---|---|
| Only BUSY variants are retried | `isBusy` (queue.ts:21-27) matches `code === 'SQLITE_BUSY'` OR message `/database is locked\|SQLITE_BUSY/i`. Bun's error shape is `{name:'SQLiteError', code:'SQLITE_BUSY', errno:5, message:'database is locked'}`. For the extended codes, `code` is the *extended* name (`SQLITE_BUSY_SNAPSHOT`, errno 517), so the `code` check alone would miss them. SQLite's `sqlite3ErrStr` masks to the primary code, though, so the message is still `database is locked` and the regex catches every `SQLITE_BUSY_*`. `SQLITE_LOCKED` (`database table is locked`, a same-connection conflict) is correctly *not* retried. Disk-full, read-only, corrupt and constraint errors do not match, so they throw at once. |
| A failed attempt is rolled back | Bun's `db.transaction` wrapper issues ROLLBACK on throw. PoC: after a BUSY throw, `db.inTransaction === false`. `enqueue` has exactly one caller (hook-entry.ts:225), which is never inside an outer transaction, so a retry never runs inside an open transaction or savepoint. Reusing the prepared statements after a rollback is safe. |
| A retry cannot double insert or reorder | BUSY is raised while the write lock is acquired at the first INSERT. In WAL a COMMIT does not need a further lock, so "failed but committed" cannot happen. The retry reuses the same `event` object (same `event_id` and `ts`), and the flusher reads `ORDER BY ts` (queue-reader.ts:128), not rowid, so a late insert does not reorder anything. `INSERT OR IGNORE` is belt and braces here. The prune `log()` calls inside the transaction run only after the lock is held, so a retry does not duplicate them. |
| Pragmas are where the author assumes | `busy_timeout=100` is set before `journal_mode=WAL` (queue.ts:116-119), and both are per-connection on every `openQueue`. |
| The wait does not burn CPU | SQLite's busy handler sleeps (usleep backoff 1, 2, 5 ... 100 ms). It does not spin. PoC: one enqueue against a held lock took 607 ms wall and 3.6 ms user CPU. It does not touch the JS event loop (the hook has no event-loop work to starve anyway). |
| Exit-0 still holds | When retries are exhausted, `retryBusy` rethrows the BUSY error. hook-entry.ts:231-233 catches it and logs `hook.queue.enqueue_failed`. The outer `try` (hook-entry.ts:295) is a second net. `retryBusy` has no timer or async path that could escape. |
| The uncontended hot path is unchanged | There are no new imports and no module-load work. The only additions are one closure and one try/catch frame (the old code also built a `db.transaction` wrapper on every call). In-process A/B, 20k enqueues per run, 3 runs each, parent `queue.ts` against HEAD: mean 0.053-0.062 ms (parent) vs 0.051-0.073 ms (HEAD), with p50 equal within noise. Cold-start bench (`PERF_COLD_ONLY=1 PERF_NO_WRITE=1 PERF_COLD_ITERATIONS=40`, HEAD binary): pre-tool-use p50 90.8 ms, p99 123 ms. That number is entirely Bun binary start-up in this sandbox (AGENTS.md "perf budget"), so it cannot see a sub-ms change. No parent binary was built: the code-level diff adds nothing at load time, so the A/B above is the meaningful comparison. |
| Retries do not starve the lock holder | In WAL, a waiting writer takes no pending lock, so waiters never block the holder, the flusher (`busy_timeout` 5000) or the tail. Waiters sleep, so on a CPU-starved box they do not compete with a descheduled holder for CPU either. |

---

## Findings

### F1 (major, blocks the merge): the latency bound is per event, so a multi-event hook can block for N x 600 ms

- **Evidence.** `retryBusy` wraps each `enqueue` (queue.ts:211), and hook-entry.ts:223-234 calls `enqueue` once per event in a loop. Claude Code's Stop `mapBatch` (`stopWithUsage`, claude-code.ts:258-315) emits one event per assistant entry since the cursor, through an *uncapped* `readNewLines` (tail-read.ts:18). Every tool call is a separate assistant entry, so one Stop routinely carries tens of events, and a cold Stop carries the whole session. Codex's `mapBatch` also emits several events.
- **PoC** (lock held by a separate process for 20 s, the real `openQueue`):
  `{"N":1,"fail":1,"total_ms":606}` and `{"N":10,"fail":10,"total_ms":6063,"per_event_ms":[607,605,...]}`.
  Before the commit this was N x 100 ms. Now it is N x ~606 ms.
- **Failure scenario.** A resident flusher or `aiot import` holds the lock across a burst, or a box is CPU-starved, as in the author's own diagnosis. The user finishes a 50-tool turn, and the Stop hook blocks the end of the turn for about 30 s. A long or cold session runs into Claude Code's hook timeout, which kills the hook mid-loop. The doc comment's "worst case is bounded at (1 + this) x the busy timeout" (queue.ts:16-17) and the AGENTS.md sentence are both true only per row.
- **PreToolUse in isolation.** One event goes from a 100 ms to a ~606 ms worst case. That is acceptable only as a rare tail under contention, and it now contradicts the comment at queue.ts:112-114 ("100ms ... is the most latency we are willing to add to the host agent's tool call"). I would accept 600 ms for a single-event tool hook if the comment and docs are updated. A lower bound (for example 3 retries, ~400 ms) would cover the measured 140-260 ms deschedules with margin.
- **Fix (pick one, preferably both).**
  1. Give the whole hook one retry budget. Pass a deadline into `enqueue` (or have `retryBusy` take one), something like `startedAt + 600 ms`, and stop retrying once the hook has spent it. Later events in the batch then get a single 100 ms attempt.
  2. Enqueue a batch atomically. Add an `enqueueBatch` that inserts all of a hook's events plus the cap prune in one transaction under `retryBusy`. That is one lock acquisition per hook, not N, so the worst case is 600 ms regardless of N. It also fixes F2.

### F2 (major, blocks the merge with F1; pre-existing, but the retry changes when it fires): a partial enqueue commits the cursor and permanently loses turns

- **Evidence.** hook-entry.ts:243-252 runs `commitDeferred()` whenever `enqueued > 0`, even if some events in the batch failed. The comment justifies this with dedupe, but dedupe protects only rows that are *re-read*. A failed row sits *before* the committed cursor, so nothing ever reads it again.
- **PoC** (lock held 900 ms, 4 events): `{"N":4,"ok":3,"fail":1,"per_event_ms":[605,303,0,0]}`. Event 1 (a Stop turn carrying the `llm` usage block) is dropped. Events 2-4 succeed, the cursor is committed past turn 1, and its token usage is lost for good. `sessions.total_cost_usd` stays permanently low, which is exactly the failure that lib/deferred-commit.ts was written to prevent.
- **Why the commit matters.** Before 9d661c4, the same 900 ms hold failed all 4 events (4 x 100 ms < 900 ms), which hit `discardDeferred` and was re-read at the next Stop with no loss. The longer per-event window makes it more likely that the holder lets go *in the middle* of a batch, which is the partial case. Across all timings the retry still reduces loss overall, but for this class it turns recoverable outcomes into permanent ones.
- **Fix.** Use F1 option 2 (one transaction per batch, all or nothing), or commit deferred reads only when `enqueued === events.length`. The "re-read grows without bound" worry in the comment applies only under *persistent* failure, which is already the all-fail path.

### F3 (minor): other hook writes that still drop or delay under the same contention

| Path | Under BUSY | Loss? | Severity |
|---|---|---|---|
| `openQueue` → `ensureSchema` first-contact IMMEDIATE migration (queue-schema.ts) | `hook.queue.open_failed`, event dropped, no retry | Event lost, but only once per upgrade window | minor |
| `claimDrainerSpawn` UPDATE (lease.ts:312-319), on-demand mode only | 100 ms wait, throw, `drain.spawn_failed` | No loss. Delivery of that SessionEnd and its transcript waits for the next SessionStart catch-up, which can be days away | minor (worth a `retryBusy` with 1-2 retries, or a log level that is easy to alert on) |
| Tail `enqueueChunk` (hook-entry.ts:44-55) | Already retries until the 700 ms deadline, then `hook.tail.failed: database is locked` | Rows stay behind the cursor (exact). For an ended session they wait for `aiot import` or a resume, which is documented | minor, pre-existing |
| Ship marker / `markShipFinal` (shipper.ts:108-189) | Plain files (tmp + rename), never touch SQLite | n/a | none |
| Deferred cursors and accumulators | Files, committed only after the enqueue | See F2 | covered by F2 |
| PreToolUse/PostToolUse `enqueue` after 6 failures | Logged and dropped | **Permanent loss.** There is no side channel to recover a tool event. | residual (see F5) |

There is a one-line alternative worth recording: `busy_timeout = 600` for the hook connection would cover open, schema, enqueue *and* the claim with one setting. The trade-off is that the tail's per-chunk overrun of its deadline would grow from 100 ms to 600 ms, so `enqueueMany` would need its own lower timeout. The author's per-call retry is the more targeted choice, and that is fine.

### F4 (minor): no jitter, no fairness, and longer-lived hook processes under a herd

- Each retry restarts SQLite's backoff at 1 ms, and nothing sleeps between attempts. The busy handler is not FIFO, so a hook that started waiting early has no priority over newcomers, and a single hook can lose all 6 attempts during sustained churn while later hooks win. Jitter would not change this much: polls are cheap, and in WAL they do not slow the holder.
- The real cost of a herd is memory. Dozens of Bun processes (the runtime binary is about 105 MB on disk) now live up to 6 times longer at the same moment. That is acceptable, but it is a reason to keep the per-hook budget from F1 tight.
- Fix: nothing required beyond F1. Optionally add `Bun.sleepSync(random(0..10))` between attempts.

### F5 (minor, follow-up, not a blocker): drops are invisible outside the local log

- `hook.queue.enqueue_failed` does not record attempts or elapsed time. Nothing reaches the server, so a dashboard cannot tell "no activity" from "dropped under contention". The retry narrows the window, but tool events have no recovery path, so this is still silent data loss.
- Fix: include `{attempts, elapsed_ms}` in the log line, and keep a `dropped_events` counter in `drain_state` that the flusher or drainer reports. A durable fallback (append the row to an O_APPEND spool file under `~/.aiot/spool/` that the flusher ingests) closes the gap completely. I would track that as a follow-up task rather than block on it: the retry is a strict improvement once F1 and F2 are fixed.

### F6 (minor): `queue-busy.test.ts` proves the happy case but misses the edges

- **Real separate process?** Yes. `queue-lock-holder.ts` runs `BEGIN IMMEDIATE` in a child process and reports the epoch at which it took the lock.
- **Timing margins.** "It really outlasted one timeout" (`Date.now() - t0 > 100`) requires the time from the holder's `locked` timestamp to `t0` to stay under 60 ms (hold 160 minus timeout 100). If it does not, the first attempt succeeds and the assertion *fails*. Measured latency from the holder's timestamp to the test reading it, over 20 spawns: 0-3 ms idle, 0-20 ms with 16 busy loops on 4 vCPUs. The test passed 10 of 10 runs under 3x CPU oversubscription. Flake risk is low but not zero on a 2-vCPU runner. Raising the hold to 250 ms costs nothing and doubles the margin. The `< 900` bound for 6 attempts (measured 606 ms) leaves about 300 ms across about 70 usleeps. That is fine.
- **Gaps.**
  - (a) No test that a non-busy error is *not* retried (for example a read-only DB, or a corrupt file, which must take about 0 ms, not 600).
  - (b) No test that `SQLITE_BUSY_SNAPSHOT` is classified as busy (today only the message regex catches it, so a future "tidy" that matches on `code` alone would silently stop retrying).
  - (c) No test of the multi-event or partial-batch behaviour (F1 and F2).
  - (d) The test does not show that the retry is *needed*. It does fail on the parent (a 160 ms hold beats a single 100 ms wait), so it is a valid regression test, but say so in the comment.

### F7 (minor): the e2e rewrite trades a timing guarantee for determinism

- The old tests asserted that the SessionEnd row and marker exist **150 / 250 ms after spawn**. That is a real latency guarantee: the durable part comes first and fast. The new tests `until()` both exist and then assert that both exist (session-end.e2e.test.ts, around line 228). Those two assertions are now tautological, because a SIGKILL cannot remove a committed row or a renamed file.
- What remains meaningful is equally strict: killed mid-tail (`Stop < TURNS`), the cursor never runs ahead of queued Stops, and the rerun reaches exactly `TURNS` (no duplicates). Nothing was lost on those.
- What is no longer tested anywhere is how *soon* the row and marker become durable relative to Claude Code's 1.5 s kill. With F1's retry inside the primary SessionEnd enqueue, that point can now move up to about 600 ms later. Only the 400 ms holder test (`elapsed < 1_300` for the whole hook) still bounds it indirectly.
- A kill *before* the SessionEnd row exists loses that one event, which no hook design can prevent. The cursor is untouched in that case, so no turn is lost. That is acceptable, and it is now untested.
- Fix: assert a bound on time-to-durable from the hook's own log timestamps (start to `SessionEnd` committed, under 1 s even with the lock held for 400 ms). Optionally keep one "kill at a fixed offset from spawn, assert the cursor is unmoved or exact" case, which tolerates the start-up race instead of retrying it away.

### F8 (nit): stale or imprecise text

- queue.ts:112-114 still says 100 ms is the most latency we are willing to add. Update it to the new per-hook bound.
- queue.ts:16-17 and the AGENTS.md paragraph should say "per row" (or "per hook" once F1 is fixed).
- The comment at queue.ts:160-161 credits `INSERT OR IGNORE` for retry safety. The real guarantee is the rollback (BUSY happens before anything is written). Say that, so nobody later "optimises" the IGNORE away and believes the retry has become unsafe.

---

## Ordered fix list

1. **(F1, F2) Enqueue a hook's events in one all-or-nothing transaction under `retryBusy`**, or at minimum share one ~600 ms retry deadline across the batch and commit deferred reads only when every event was queued. Add a test with a 4-event batch and a lock released mid-batch, asserting no partial commit, and a test that N events under a held lock take about one budget, not N.
2. **(F8) Fix the stale latency comments** (queue.ts:16-17, 112-114, 160-161) and the AGENTS.md wording.
3. **(F6) Harden `queue-busy.test.ts`**: raise the hold to about 250 ms; add a "non-busy error is not retried and returns fast" case and a `SQLITE_BUSY_SNAPSHOT` classification case.
4. **(F7) Restore a time-to-durable assertion** for the SessionEnd row and marker in the e2e.
5. **(F3) Retry `claimDrainerSpawn`** once or twice on BUSY (on-demand SessionEnd), and consider the same for first-contact `ensureSchema`.
6. **(F5, follow-up task)** Add `attempts`/`elapsed_ms` to `enqueue_failed`, a dropped-event counter reported to ingest, and a durable spool fallback.
