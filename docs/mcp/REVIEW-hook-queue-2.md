# Adversarial review 2: 706f162 `fix(hook): bound the enqueue retry per hook and keep the cursor behind failed batches`

Scope: the fix round for [`REVIEW-hook-queue.md`](REVIEW-hook-queue.md): `apps/hook/src/lib/queue.ts`
(`retryBusy`, `isBusy`, `writeBatch`/`enqueueBatch`), `apps/hook/src/hook-entry.ts`,
`apps/hook/src/lib/drainer-spawn.ts` (`claimWithRetry`), `queue-lock-holder.ts`, the rewritten
`queue-busy.test.ts`, the new `hook-session-end.test.ts` block, the `session-end.e2e.test.ts`
time-to-durable change and the `apps/hook/AGENTS.md` paragraph. Read against `apps/hook/AGENTS.md`
(always exit 0, tiny hot path, cold-start p99 < 15 ms).

Environment: Bun 1.4.4, Linux x64, 4 vCPU sandbox (2-vCPU runs pinned with `taskset -c 0,1`). PoC
scripts live in the reviewer's scratchpad, not in the repo; the relevant ones are summarised inline.
The parent-revision baseline came from `git archive 706f162^`, and the mutation runs used a temporary
`git worktree` on tmpfs that was removed afterwards.

**Verdict: SHIP WITH FIXES.** Both earlier majors are closed in the code: F1 is bounded per hook, and
F2 can no longer leave a partial batch. The uncontended path costs the same as before. Nothing I found
loses data in the normal case or breaks exit-0. What remains is mostly about the tests and the docs.
The hook-level tests would still pass if `hook-entry` went back to the per-event loop and the
partial-batch cursor commit, so F1 and F2 at the hook level have no regression guard. The e2e
"durable within 5 s" bound is too loose to catch what its comment says it catches. The docs make two
claims the code does not keep ("BEGIN IMMEDIATE", and "the cursor commits only when the whole batch was
queued", which a same-transaction cap prune can break).

---

## Earlier findings: are they closed?

| Earlier | Status | Evidence |
|---|---|---|
| F1: per-event budget, N x 600 ms | **Closed in code** | Same PoC as before (10 events, lock held 20 s by a separate process): `{"N":10,"ok":false,"total_ms":572,"rows":0}`. Before the fix this took 6063 ms. One budget for the whole batch (queue.ts:47-60, 184-240). |
| F2: partial enqueue commits the cursor | **Closed in code** | 900 ms hold, 4 events, 3 runs: `ok:false, rows:0` each time (544-562 ms), so the batch is all or nothing. A 450 ms hold gives `ok:true, rows:4` in 462 ms. hook-entry.ts:224-261 sets `enqueued` to 0 or N and commits only on N. Nothing that can throw sits between `enqueueBatch` and `commitDeferred` (the assignment and the comparison cannot throw). |
| F3: schema upgrade / claim not retried | Closed | `retryBusy(() => ensureSchema(db))` (queue.ts:151). ensureSchema re-reads `user_version` inside `.immediate()`, so a retry is safe. `claimWithRetry` (drainer-spawn.ts:99-105) re-evaluates `Date.now()` on each attempt. Both have tests that would fail on the parent (a 250 ms hold against one 100 ms wait). |
| F4: jitter | Closed | 5-25 ms `Bun.sleepSync` between attempts. |
| F5: drop counter / spool | Open (follow-up, as agreed) | `enqueue_failed` now logs `events`, but not `attempts` or `elapsed_ms`. |
| F6: test gaps | Mostly closed | Non-busy, SQLITE_LOCKED, extended codes, atomicity and the shared deadline are all covered at the queue level. See N1 for what is still missing at the hook level. |
| F7: time-to-durable | **Not really closed** | See N2. |
| F8: stale comments | Mostly closed | See N4. |

### Remaining paths where the cursor could move without a durable queue entry (attack 1)

- **Exception paths.** `enqueueBatch` either returns (COMMIT done) or throws (rolled back, `db.inTransaction`
  false). `commitDeferred` runs only after it returns. No path commits the cursor on a throw.
- **Durability.** `synchronous = NORMAL` in WAL means a commit can be lost on *power* loss (not on a
  process kill) while the cursor file survives. This is pre-existing and out of scope.
- **INSERT OR IGNORE treating a skipped row as success.** It is right for its intended case: a re-read
  turn whose deterministic id is already queued (`event_id TEXT PRIMARY KEY`), and ingest dedupes the
  same way. It also silently swallows **NOT NULL** violations. PoC: `enqueueBatch([okRow, {ts: null}])`
  and `{ts: undefined}` both return without an error and leave only `okRow`. That row is then counted
  as queued and the cursor moves past it. Today `normalizeTs` (claude-turns.ts:31) always produces a
  string, so this cannot be reached. It is a nit (N6), but it is how the next adapter bug becomes silent
  loss.
- **The cap prune inside the same transaction can delete the batch's own rows, and the cursor still
  commits** (N3, below).

---

## New findings

### N1 (major, tests): reverting hook-entry to the F1/F2 bug passes every hook-level test

- **Evidence.** In a temporary worktree I restored the pre-fix `hook-entry` loop: `queue.enqueue` per
  event, with `if (enqueued > 0) commitDeferred()`. Then I ran
  `bun test src/hook-entry.test.ts src/hook-session-end.test.ts src/lib/queue-busy.test.ts src/lib/queue.test.ts`.
  The result was **42 pass, 0 fail**. Both new tests in the "cursor follows the whole batch" block pass
  against the reverted code (2 pass).
- **Why.**
  - *"a lock held past the deadline ..."* (hook-session-end.test.ts:296-311) uses a signal hold. Under the
    per-event loop every event fails too, so `enqueued = 0`, the code discards, and the test sees 0 rows
    and cursor 0. Its timing assertion, `elapsed < 5_000 // one budget for 4 turns, not 4`, cannot tell
    the two cases apart: 4 x ~600 ms = 2.4 s is also under 5 s.
  - *"a lock released inside the budget ..."* uses a 250 ms hold. The first per-event attempt waits it out,
    and the rest succeed.
  - The queue-level tests exercise `enqueueBatch` directly, so nothing pins that `hook-entry` *calls* it.
- **Failure scenario.** A later refactor of `runHook` brings back the per-event loop (for example to log
  each failed event). F1 (N x 600 ms blocked Stop) and F2 (permanent loss of token usage) return with
  green CI.
- **Fix.**
  1. Use 10 or more turns and bound `elapsed` by `ENQUEUE_BUDGET_MS + 100 + slack` (the queue test's
     `MAX_HOOK_WAIT_MS`, 1.6 s), not 5 s.
  2. Add a deterministic partial-batch test at the hook level that needs no timing. Use a test adapter whose
     `mapBatch` returns `[goodTurn, poisonTurn]`, where the poison is something `JSON.stringify` or the bind
     rejects, and assert 0 rows and an unmoved cursor. A per-event loop queues `goodTurn` and commits, so the
     test fails on the regression.

### N2 (minor, tests): `DURABLE_WITHIN_MS = 5_000` does not catch what its comment says it catches

- **Evidence.** The comment at session-end.e2e.test.ts:82-89 says the bound "still fails if the hook stops
  writing them promptly (e.g. the tail ... moved in front of them)" and calls 5 s "far below the tail's
  700 ms x many". The tail is not "x many". It is capped at `TAIL_BUDGET_MS = 700` from `startedAt` in
  total (hook-entry.ts:31, 71).
  - **Measured.** In the worktree I instrumented the kill tests at HEAD. Time-to-durable was **102-152 ms**
    over 4 runs.
  - **Mutation.** I moved `queueTail` in front of the SessionEnd enqueue. Time-to-durable became
    **617 ms**, and the `durableAfter < 5000` assertion **passed**.
  - That run failed only on `Stop < TURNS`, because on this box's fast storage the tail queued all 10,000
    turns within 700 ms. On a slower disk (AGENTS.md cites about 5,400 turns per SessionEnd) that
    assertion holds too, and the mutation passes the whole test.
- **Failure scenario.** A regression delays the durable SessionEnd row and marker to about 1-1.4 s.
  Claude Code's 1.5 s kill then lands before them on a slow machine, and the test stays green.
- **Fix.** Bound it at about 1,000 ms. That is about 6x the measured healthy value, under the 1.5 s kill,
  and it catches the mutation. Fix the comment's arithmetic. On a very slow runner, measure from the hook's
  own `startedAt` via a log line instead of from spawn, which removes binary start-up from the number.

### N3 (minor, pre-existing, but the new doc claim is false): the cap prune in the same transaction deletes the batch's own turns, and the cursor still commits

- **Evidence.** `writeBatch` inserts and then prunes `depth - max` rows, oldest `ts` first (queue.ts:199-205).
  Stop turns carry their *transcript* timestamps, so a cold or long Stop's turns are the oldest rows.
  PoC with `AIOT_QUEUE_MAX_EVENTS=10`, 8 live rows, then `enqueueBatch` of 5 turns an hour old:
  `{"threw":false,"turns_queued_and_kept":["turn-3","turn-4"]}`. Three of the five were inserted and
  deleted in the same transaction. `enqueueBatch` reported success, so the cursor commits past all five.
- **Context.** The old per-event `enqueue` did the same thing, so this is not a regression. It only happens
  when the queue is at its cap (50,000 rows or 100 MB, so a long offline stretch), and the cap's purpose is
  to drop data. But AGENTS.md now says "the transcript cursor ... commit[s] only when the whole batch was
  queued". The same file explains that `enqueueMany` *refuses* rather than prunes for exactly this reason
  ("pruning deletes the oldest rows by ts, which for a transcript tail are the rows just inserted, while the
  cursor moves past them"). The two batch paths now handle the same hazard in opposite ways.
- **Fix.** Pick one:
  - Prune before inserting, excluding the batch, sized `depth + N - max`.
  - Like `enqueueMany`, refuse a batch whose own rows would be pruned. The batch throws, the cursor stays,
    and the turns wait for room.

  At minimum, qualify the AGENTS.md sentence.

### N4 (nit, docs): `enqueueBatch` is not `BEGIN IMMEDIATE`

- **Evidence.** `writeBatch` calls `db.transaction(...)` through `retryBusy(write)` (queue.ts:184, 239), and
  Bun's default is a DEFERRED `BEGIN`. PoC against a held lock:
  - the default transaction's body ran in 5 ms (BEGIN took no lock);
  - `.immediate()` failed after 101 ms with `database is locked`.

  It is safe today, because the first statement is the INSERT, and SQLite runs the busy handler while it
  takes the write lock for a fresh transaction (no `BUSY_SNAPSHOT` window). Still, AGENTS.md:226 and the
  commit message say `BEGIN IMMEDIATE`.
- **Fix.** Call `retryBusy(() => write.immediate())`, which makes the docs true and is robust if someone puts
  a read first. Or correct the docs.
- **Other stale text.**
  - AGENTS.md:210 says the SessionEnd is queued "with the single-row `enqueue`", but it now uses `enqueueBatch`.
  - `Queue.enqueue` has **no production caller** left; only tests use it. Either delete it or say it is a
    test convenience.

### N5 (minor): worst-case wall time per hook, and the SessionEnd now crowds its 1.5 s kill

**Waits on the path** (all synchronous, all bounded):

- **Steady-state `ensureSchema`**: one `user_version` read. On first contact with an old schema it can take
  up to 500 ms of budget plus one 100 ms attempt.
- **`enqueueBatch`**: up to 500 ms plus one 100 ms attempt. Measured 544-572 ms.
- **On-demand terminal hooks only**: the claim, up to 300 ms plus 100 ms.
- **SessionEnd only**: the tail runs to `startedAt + 700`. `enqueueChunk` can overrun that by one 100 ms
  busy wait (pre-existing).
- **Not counted**: binary start-up and stdin.

**Is the loop bounded?** Yes.

- `performance.now()` is monotonic.
- Each sleep is `min(left, 5..25)` with `left > 0`. Fractional values are accepted, and the PoC
  `Bun.sleepSync(0.0001)` / `12.7` did not throw.
- No attempt starts after the budget runs out.
- A throw from the clock or the sleep is not busy, so it propagates to hook-entry's `try`.

| Hook | Steady state, worst | First contact (schema upgrade), worst |
|---|---|---|
| PreToolUse / PostToolUse | ~0.6 s + start-up | ~1.2 s + start-up |
| Stop (on-demand) | ~1.0 s + start-up | ~1.6 s + start-up |
| SessionEnd (on-demand) | 0.6 + ~0.2 (tail to its deadline plus overrun) + 0.4 = **~1.2 s + start-up** | ~1.8 s, **past the 1.5 s kill** |

- **PreToolUse.** 0.6 s is a rare tail, reached only under sustained contention, and acceptable given the
  alternative (a dropped tool event with no recovery path). The AGENTS.md text says so honestly.
- **SessionEnd.** The kill lands after the durable row and marker. What it loses is the drainer *spawn*,
  so the events wait for the next SessionStart. That is the documented consequence, so this is minor.
- **Fix.** Give `claimWithRetry` the time left, not a fixed 300 ms. For SessionEnd, use
  `min(300, startedAt + ~1_100 - now)`, so the claim never pushes the hook past the kill.

**Batch size is unbounded, but it does not starve anyone in practice.** One transaction of N realistic
rows (~800 B each, tmpfs), while a second process ran single-row enqueues every 2 ms:

| N | batch_ms | worst prober wait |
|---|---|---|
| 5,000 | 15 ms | 19 ms |
| 20,000 | 58 ms | 54 ms |
| 50,000 (= the event cap) | 157 ms | 148 ms (1 write > 100 ms, which the retry absorbs) |

- RSS grew by only 4-6 MB.
- AGENTS.md measured 104-134 ms for 10,000 rows on real disk, so expect about 2x on spinning or encrypted
  storage.
- A batch would need about 200k rows to hold the lock past another hook's whole 600 ms budget.
- Contrast with the parent: the per-event loop released the lock between events. One batch now holds it
  continuously, which is the reason `queueTail` chunks.
- **Fix (optional).** Chunk `enqueueBatch` above ~2,000 rows inside one budget. Committing per chunk would
  reopen F2 unless the cursor commit is per chunk too, as the tail does. Not needed for the merge.

### N6 (minor): poison rows and persistent failure (attack 3)

- **Can one row block every event of a hook?** Yes, by construction. The new test "a batch with a failing
  row rolls the earlier rows back" pins exactly that, and there is no quarantine or per-event fallback.
- **Reachability.** Content-specific poison is practically unreachable:
  - Events are built from `JSON.parse` output, so `JSON.stringify` cannot throw on BigInt or cycles.
  - `ts` is always normalised.
  - `SQLITE_TOOBIG` needs a payload of 1 GB or more.

  The realistic persistent failures are environment-wide: `SQLITE_FULL` (this sandbox's disk filled
  during the review), `IOERR`, `READONLY`, `CORRUPT`. Those failed every per-event insert too, so the
  cursor stayed under the parent as well. That is no regression.
- **Effect.** Each later Stop re-reads and re-maps everything since the cursor, so cost grows linearly
  per Stop for as long as the failure lasts. It is bounded by the transcript size and costs milliseconds
  per MB. That is the trade the design chose, and it is correct: a per-event fallback would reintroduce
  F2 unless the cursor were per-turn.
- **Fix.**
  - Log the SQLite `code` in `enqueue_failed`, so a persistent non-busy failure can be told apart from
    contention.
  - Count consecutive failures (for example in the deferred cursor file) and log once at `error` after K.

  Not a blocker.

### N7 (nit): `isBusy` (attack 4)

- **Codes.** All `SQLITE_BUSY_*` match via the message `database is locked`. The test pins
  `RECOVERY/SNAPSHOT/TIMEOUT`.
- **Not matched, correctly.** `SQLITE_LOCKED` (`database table is locked`) and the schema-lock message
  `database schema is locked: main` do not match.
- **A gap.** An error whose `code` is an extended busy name but whose message is something else (for
  example `{code:'SQLITE_BUSY_TIMEOUT', message:'x'}`) is *not* matched. Bun never produces that shape
  today, so this is only a nit. Use `/^SQLITE_BUSY/.test(code)` to make the classification independent of
  the message.
- **False positive.** Any error whose message contains "database is locked" is retried. No non-SQLite code
  runs inside the transaction except `log()` (which swallows) and `statSync` (wrapped), so this cannot
  happen in practice.

### N8 (nit, tests): test hygiene

- **Signal-mode holders.** `release()` is not called in a `finally`. If an assertion between hold and
  release fails, the holder keeps the lock on the old temp DB for up to its 30 s cap. Each test gets a
  fresh `tmpHome`, so this cannot cascade, and the process exits by itself. It is reparented, not a zombie.
  Wrap the hold in `try/finally`.
- **Robustness.** On 2 pinned vCPUs with 4 busy loops (3x oversubscription), `queue-busy.test.ts` together
  with `hook-session-end.test.ts` passed **6 of 6**. Margins are adequate:
  - 250 ms hold against a 500 ms budget;
  - a 1,000 ms slack on the upper bounds;
  - a `>= budget - 50` lower bound with signal holds.
- **Coverage.** The queue-level F1 test (10 events, `< 1.6 s`) does catch a per-event budget (about 6 s).

### Perf budget (attack 5): no regression

- **Load time.** Nothing new runs at module load. The new exports are constants and functions. The import
  in `drainer-spawn.ts` became a value import of `./queue`, which `hook-entry` already loads.
- **Per invocation, uncontended.** The additions are:
  - one `retryBusy` closure around `ensureSchema` (one `performance.now()`);
  - the `events.map` array;
  - the same single transaction as before.

  There is no new pragma or query.
- **A/B, in process.** `openQueue` + one event + `close`, 3,000 iterations, 3 runs each, parent
  `enqueue` vs HEAD `enqueueBatch`:

  | | p50 | p99 | mean |
  |---|---|---|---|
  | parent | 0.091-0.105 ms | 0.97-1.04 ms | 0.149-0.158 ms |
  | HEAD | 0.096-0.098 ms | 0.99-1.04 ms | 0.150-0.159 ms |

  The two are identical within noise. Cold start is dominated by Bun binary start-up (see the first review),
  so it cannot see a difference this small.

### Out of stated scope (attack 7)

- The commit stays in scope. Its extra changes are all small and correct:
  - `queue-lock-holder.ts` gains `process.exit(0)` and a signal mode, so its stdin reader cannot keep it
    alive;
  - `isBusy`, `retryBusy` and `ENQUEUE_BUDGET_MS` are now exported for tests and `drainer-spawn`;
  - the AGENTS.md paragraph is rewritten (see N3/N4 for its inaccuracies).
- **Pre-existing, noticed in passing, worth a separate task:**
  - **The e2e harness leaks its build directory.** `lib/e2e-harness.ts` `buildBinary()`
    (`mkdtempSync(tmpdir(), 'aiot-bin-')`, line 26) never removes it. That is about 106 MB per e2e run, and
    thousands of these directories had accumulated in `/tmp`. The root volume of this sandbox briefly hit
    0 MB free during the review.
  - **The tail's retry uses a wall-clock deadline.** `enqueueChunk` compares against `Date.now()` (wall
    clock), not monotonic time, so a backward clock step during contention extends it.

---

## Ordered fix list

1. **(N1)** Give hook-entry a regression test for F1/F2.
   - Add a deterministic partial-batch case: a two-event `mapBatch` with one poison event, asserting 0 rows
     and an unmoved cursor.
   - Tighten the 4-turn timing bound to `ENQUEUE_BUDGET_MS + 100 + slack` with 10 or more turns.
2. **(N2)** Set `DURABLE_WITHIN_MS` to about 1,000 ms and fix its comment (the tail is 700 ms total, not
   "x many").
3. **(N3)** Make `enqueueBatch` stop pruning its own rows: prune pre-existing rows before the insert, or
   refuse like `enqueueMany`. At least correct the AGENTS.md "commit only when the whole batch was queued"
   sentence.
4. **(N5)** Give the SessionEnd claim the time left before the ~1.1-1.2 s mark, not a fixed 300 ms.
5. **(N4)** Use `write.immediate()` in `writeBatch`, or drop "BEGIN IMMEDIATE" from the docs. Fix
   AGENTS.md:210 ("single-row `enqueue`"), and delete or label the now test-only `Queue.enqueue`.
6. **(N6, N7, N8)** Log the SQLite `code` and the attempt count in `enqueue_failed`. Match `^SQLITE_BUSY`
   on `code`. Use `try/finally` around the signal holders.
7. **(Follow-ups, separate tasks)** The F5 spool and drop counter, the e2e harness `/tmp/aiot-bin-*` leak,
   and the monotonic deadline in `enqueueChunk`.
