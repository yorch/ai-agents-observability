import { Database } from 'bun:sqlite';
import { chmodSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';

import type { Deadline } from './deadline';
import { log } from './log';
import { queuePath } from './paths';
import { closeOnFailure, ensureSchema } from './queue-schema';

const HOOK_BUSY_TIMEOUT_MS = 100;
/**
 * The wall-clock budget for ONE hook's writes to meet the write lock. On a loaded machine
 * (dozens of hooks starting at once) the lock HOLDER can be descheduled for longer than one
 * busy timeout, and every waiter then gave up and dropped its event (measured: 1-43 lost
 * PreToolUse events per run of the session-end e2e under load). So a write that lost the
 * race is attempted again until this budget is spent. No attempt STARTS after it, and an
 * attempt already running waits at most one busy timeout more, so a hook is delayed by at
 * most about ENQUEUE_BUDGET_MS + HOOK_BUSY_TIMEOUT_MS no matter how many events it carries
 * (a hook's events are queued as one batch under one budget, not one budget per event).
 * Retrying happens only after a failure: the uncontended path is one transaction.
 */
export const ENQUEUE_BUDGET_MS = 500;
/** Sleep between attempts: a base plus jitter, so hooks that collided do not collide again in step. */
const RETRY_BACKOFF_MS = 5;
const RETRY_JITTER_MS = 20;

/**
 * SQLITE_BUSY in any of its forms. Bun reports the EXTENDED code name (SQLITE_BUSY_SNAPSHOT,
 * errno 517) in `code`, so matching `code` alone would miss it; the message stays the
 * primary one ('database is locked'), so the regex catches every variant. SQLITE_LOCKED
 * ('database table is locked', a same-connection conflict) is deliberately not busy.
 *
 * Message-text dependency, known and accepted: only the exact code `SQLITE_BUSY` matches by
 * code. An extended code (SQLITE_BUSY_TIMEOUT ...) is recognised through the message SQLite
 * attaches to every busy variant, so an error with an extended code and an unrelated message
 * is NOT busy. Bun never produces that shape; if it ever does, match /^SQLITE_BUSY/ on `code`
 * here (queue-busy.test.ts pins the current behaviour).
 */
export function isBusy(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return (
    e?.code === 'SQLITE_BUSY' ||
    (typeof e?.message === 'string' && /database is locked|SQLITE_BUSY/i.test(e.message))
  );
}

/**
 * Run `write` again while it only loses the race for the write lock, until `budgetMs` of
 * monotonic time is spent; then rethrow the busy error. Any other error throws at once.
 * `write` must leave nothing behind when it throws (a rolled-back transaction, or one
 * atomic statement): BUSY is raised while the lock is being taken, before anything is
 * written, so a retry cannot double-apply it.
 */
export function retryBusy<T>(write: () => T, budgetMs = ENQUEUE_BUDGET_MS, deadline?: Deadline): T {
  const start = performance.now();
  for (;;) {
    try {
      return write();
    } catch (err) {
      // The site's own budget, capped by what the whole hook has left when it shares a deadline.
      const left = Math.min(
        budgetMs - (performance.now() - start),
        deadline?.remaining() ?? Number.POSITIVE_INFINITY,
      );
      if (!isBusy(err) || left <= 0) {
        throw err;
      }
      Bun.sleepSync(Math.min(left, RETRY_BACKOFF_MS + Math.random() * RETRY_JITTER_MS));
    }
  }
}
const DEFAULT_MAX_EVENTS = 50_000;
const DEFAULT_MAX_BYTES = 100 * 1024 * 1024; // 100 MB

function queueMaxEvents(): number {
  const v = process.env.AIOT_QUEUE_MAX_EVENTS;
  if (v !== undefined) {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n) && n > 0) {
      return n;
    }
  }
  return DEFAULT_MAX_EVENTS;
}

function queueMaxBytes(): number {
  const v = process.env.AIOT_QUEUE_MAX_BYTES;
  if (v !== undefined) {
    const n = Number.parseInt(v, 10);
    if (Number.isFinite(n) && n > 0) {
      return n;
    }
  }
  return DEFAULT_MAX_BYTES;
}

export type QueuedEvent = {
  event_id: string;
  payload_json: string;
  ts: string;
};

export type Queue = {
  close(): void;
  /** The open connection, so the hook can claim a drainer spawn without a second open. */
  readonly db: Database;
  /** The hook-wide retry deadline this queue was opened with, for the sites that share it. */
  readonly deadline: Deadline | undefined;
  /** One event. A convenience for tests and tools: the hook itself always uses `enqueueBatch`. */
  enqueue(event: QueuedEvent): void;
  /**
   * All of one hook's events in ONE transaction (all or nothing), under one retry budget.
   * Throws when the lock was still held at the deadline, with nothing inserted, so the
   * caller can leave its transcript cursor where it was and re-read the turns next time.
   */
  enqueueBatch(events: readonly QueuedEvent[]): void;
  /**
   * `events` in ONE transaction, for bulk work that is chunked by the caller (~500
   * rows is ~5 ms, inside the busy timeout; 10,000 in one transaction is not).
   * Unlike `enqueue` it NEVER prunes: when the rows do not fit under the event or
   * byte cap it inserts nothing and returns false, because pruning removes the
   * oldest rows by ts, which for a transcript tail are the rows just inserted, and
   * the caller is about to move a cursor past them.
   */
  enqueueMany(events: readonly QueuedEvent[]): boolean;
};

export function openQueue(path = queuePath(), opts: { deadline?: Deadline } = {}): Queue {
  const { deadline } = opts;
  // 0o700: `~/.aiot` holds this queue, whose rows are full event payloads — cwd
  // paths, repo and project names, tool arguments. Default-mode 0o755 left all
  // of that readable by every local account. `identity.json` was already 0o600;
  // this brings the directory and the queue in line with it, and with the
  // per-session state dirs the adapters create.
  mkdirSync(dirname(path), { mode: 0o700, recursive: true });
  const db = new Database(path, { create: true });
  // The DB file itself: bun:sqlite creates it 0o644, and WAL/shm siblings
  // inherit the directory. Narrow it after open, best-effort — a failure here
  // must not stop telemetry.
  try {
    chmodSync(path, 0o600);
  } catch {
    // Non-fatal: a filesystem without POSIX modes, or a pre-existing file we
    // do not own.
  }

  // bun:sqlite's busy_timeout defaults to 0 (measured): a write that meets
  // another writer fails with SQLITE_BUSY at once, and hook-entry then drops the
  // event. The competing writers are real — the flusher's delete/markAttempt
  // transactions, and several hooks firing together (parallel tool calls,
  // subagents). The wait only happens under contention, so the uncontended
  // path stays at its <10ms budget; 100ms is far longer than any of those
  // transactions (a handful of rows, ~1-5ms). A holder that is itself starved of CPU
  // can outlast it, which `retryBusy` covers with a bounded total budget (the most
  // latency a hook adds to the host agent is ENQUEUE_BUDGET_MS + this, however many
  // events it queues). Set first so the pragmas below, which can also need the
  // write lock, get it too.
  closeOnFailure(db, () => {
    db.exec(`PRAGMA busy_timeout = ${HOOK_BUSY_TIMEOUT_MS};`);
    // WAL + NORMAL is the speed/durability sweet spot for an append-only queue.
    // temp_store=memory keeps spill space off disk.
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
    db.exec('PRAGMA temp_store = memory;');
    // First contact with a legacy queue.db upgrades it in one IMMEDIATE transaction; a hook that
    // meets another upgrader or a busy flusher waits under the same budget as an enqueue.
    retryBusy(() => ensureSchema(db), ENQUEUE_BUDGET_MS, deadline);
  });

  const insert = db.prepare(
    'INSERT OR IGNORE INTO events_queue (event_id, ts, payload_json) VALUES (?, ?, ?)',
  );
  const countStmt = db.prepare<{ c: number }, []>('SELECT COUNT(*) AS c FROM events_queue');
  // Delete the N oldest rows by ts. event_id is a deterministic tie-breaker so
  // rows with identical ts values are pruned in a stable order, never randomly
  // picking the just-enqueued row among ties. The ts index makes the subquery
  // a sorted scan rather than a full-table sort. Rows of the batch being written (?1, a JSON
  // array of its event ids) are never candidates: their timestamps are the transcript's, often
  // the oldest in the queue, and the hook is about to move a cursor past them. When only batch
  // rows are left the queue overshoots its cap by at most the batch, rather than losing them.
  const pruneOldestStmt = db.prepare(
    'DELETE FROM events_queue WHERE event_id IN (SELECT event_id FROM events_queue WHERE event_id NOT IN (SELECT value FROM json_each(?1)) ORDER BY ts ASC, event_id ASC LIMIT ?2)',
  );

  // In WAL mode the .db file lags behind the .db-wal file until a checkpoint, so
  // measure both (the -wal may not exist yet: the .db size is a lower bound).
  function onDiskBytes(): number {
    let size = 0;
    try {
      size = statSync(path).size;
      size += statSync(`${path}-wal`).size;
    } catch {
      // see above
    }
    return size;
  }

  // Insert + cap enforcement in one transaction so COUNT and DELETE are atomic: without
  // this, a concurrent flusher process could insert/delete between the count and the
  // prune, making the count stale. A failed attempt rolls back whole, so a retry never
  // leaves a partial batch and cannot double-count (the guarantee is the rollback: BUSY
  // is raised before anything is written; INSERT OR IGNORE on the deterministic event id
  // is only a second belt). One closure and one transaction on the uncontended path.
  function writeBatch(events: readonly QueuedEvent[]): void {
    const write = db.transaction(() => {
      for (const event of events) {
        insert.run(event.event_id, event.ts, event.payload_json);
      }
      // Only built on the (rare) prune path.
      const batchIds = () => JSON.stringify(events.map((e) => e.event_id));

      // ── Queue caps ──────────────────────────────────────────────────────
      // Without a bound the queue grows without limit when the flusher is
      // offline or the network is down. Prune oldest rows when either the
      // event count or the on-disk byte size exceeds its cap.
      //
      // COUNT(*) over an indexed table is O(1) in SQLite (it uses the
      // sqlite_stat1 metadata, not a full scan). The stat() syscall is a
      // single inode lookup. Both are hot-path-cheap.
      const maxEvents = queueMaxEvents();
      const depth = countStmt.get()?.c ?? 0;
      if (depth > maxEvents) {
        const excess = depth - maxEvents;
        pruneOldestStmt.run(batchIds(), excess);
        log('warn', 'queue.pruned_events', { count: excess, depth, max: maxEvents });
      }

      const maxBytes = queueMaxBytes();
      // In WAL mode, the .db file lags behind the .db-wal file until a
      // checkpoint. Measure both to get an accurate picture of on-disk usage.
      // Without the -wal file, the byte cap would silently undercount and
      // fail to prune when it should.
      let fileSize = 0;
      try {
        fileSize = statSync(path).size;
        fileSize += statSync(`${path}-wal`).size;
      } catch {
        // -wal may not exist yet (fresh DB, or after checkpoint). The .db
        // size alone is still a useful lower bound.
      }
      if (fileSize > maxBytes) {
        // Prune a proportional batch: the fraction of rows corresponding to
        // the overflow fraction. One prune + one re-stat is enough — if it
        // is still over, the next enqueue prunes more. This converges without
        // a tight loop on the hot path.
        //
        // Note: SQLite does not shrink the .db file after DELETE (free pages
        // stay in the file), so the byte cap may remain triggered until a
        // checkpoint runs. The event-count cap is the primary bound; the
        // byte cap is a backstop for large payloads.
        const overflowFraction = (fileSize - maxBytes) / fileSize;
        const currentDepth = countStmt.get()?.c ?? 0;
        const toPrune = Math.max(1, Math.ceil(currentDepth * overflowFraction));
        pruneOldestStmt.run(batchIds(), toPrune);
        log('warn', 'queue.pruned_bytes', { count: toPrune, fileSize, max: maxBytes });
      }
    });
    // BEGIN IMMEDIATE: the lock is taken (and waited for under busy_timeout) at BEGIN, so a
    // later read in the body can never hit a BUSY_SNAPSHOT upgrade failure that the busy
    // handler does not retry. Free: the first statement is a write anyway.
    retryBusy(() => write.immediate(), ENQUEUE_BUDGET_MS, deadline);
  }

  return {
    close() {
      db.close();
    },
    db,
    deadline,
    enqueue(event) {
      writeBatch([event]);
    },
    enqueueBatch(events) {
      if (events.length > 0) {
        writeBatch(events);
      }
    },
    enqueueMany(events) {
      if (events.length === 0) {
        return true;
      }
      return db
        .transaction(() => {
          const depth = countStmt.get()?.c ?? 0;
          if (depth + events.length > queueMaxEvents() || onDiskBytes() > queueMaxBytes()) {
            return false;
          }
          for (const event of events) {
            insert.run(event.event_id, event.ts, event.payload_json);
          }
          return true;
        })
        .immediate();
    },
  };
}
