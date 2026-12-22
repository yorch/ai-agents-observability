import { Database } from 'bun:sqlite';
import { chmodSync, existsSync, linkSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { recordDrop } from './drop-counter';
import { type InstallMode, readMode, writeMode } from './lease';
import { log } from './log';
import { queuePath } from './paths';
import { openQueueReader, type QueueReader, queueFileId } from './queue-reader';
import { ensureSchema } from './queue-schema';
import { residentServiceFiles } from './service-files';

/**
 * A damaged queue.db fails every hook and every delivery, for good. It is MOVED ASIDE,
 * never deleted (`queue.db.corrupt-<ms>` and its -wal/-shm; `aiot status` names it,
 * `aiot purge-local` removes it), and a fresh queue takes its place.
 */

/** SQLite says the FILE is damaged. A busy, unreadable or full database is not that. */
export function isCorrupt(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown };
  return (
    (typeof e?.code === 'string' && /^SQLITE_(CORRUPT|NOTADB)/.test(e.code)) ||
    (typeof e?.message === 'string' &&
      /disk image is malformed|file is not a database/.test(e.message))
  );
}

/**
 * What a damaged queue still says: its row count (null when unreadable) and the install
 * mode. Without the mode an on-demand install would come back as `resident`, with no
 * daemon to deliver anything, so an unreadable one is inferred from the service files.
 */
function salvage(path: string): { events: number | null; mode: InstallMode } {
  let events: number | null = null;
  let mode: InstallMode | null = null;
  try {
    const db = new Database(path, { readonly: true });
    try {
      mode = readMode(db);
      events = db.query<{ c: number }, []>('SELECT COUNT(*) AS c FROM events_queue').get()?.c ?? 0;
    } finally {
      db.close();
    }
  } catch {
    // whatever was read before the damage still counts
  }
  mode ??= residentServiceFiles().some((file) => existsSync(file)) ? 'resident' : 'on-demand';
  return { events, mode };
}

/** The install mode of a queue that cannot be opened, changing nothing. */
export function salvagedMode(path = queuePath()): InstallMode {
  return salvage(path).mode;
}

/** How long a process that delivers waits for another one's recovery (a few ms of work). */
const RECOVERY_WAIT_MS = 5_000;

/** The file whose lock serialises recoveries. Always empty, removed only by `purge-local`. */
export function recoveryLockPath(path = queuePath()): string {
  return `${path}.recovery-lock`;
}

/** Where the replacement is built. Only ever touched under the recovery lock. */
function replacementPath(path: string): string {
  return `${path}.new`;
}

/**
 * Run `fn` holding the recovery lock, or throw SQLITE_BUSY after `waitMs`. The lock is
 * SQLite's own on an empty database: the OS drops it when its holder dies, however that
 * happens, so there is no stale lock to recognise and no way for two processes to break
 * the same one. The file stays, because unlinking it would let a waiter and a newcomer
 * each lock a different one.
 */
function withRecoveryLock(path: string, waitMs: number, fn: () => void): void {
  const lock = new Database(recoveryLockPath(path), { create: true });
  try {
    try {
      chmodSync(recoveryLockPath(path), 0o600);
    } catch {
      // best-effort, like queue.db itself
    }
    lock.exec(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(waitMs))};`);
    lock.exec('BEGIN EXCLUSIVE');
    fn();
  } finally {
    lock.close();
  }
}

/** Remove a database and its siblings. */
function removeDatabase(path: string): void {
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

/** Write a complete empty queue, install mode included, as the single file `path`. */
function buildQueue(path: string, mode: InstallMode): void {
  removeDatabase(path); // left by a process that died here
  const db = new Database(path, { create: true });
  try {
    chmodSync(path, 0o600);
  } catch {
    // best-effort, like queue.db itself
  }
  try {
    // Already in WAL mode, so the first hooks to open it need not race to switch it.
    db.exec('PRAGMA journal_mode = WAL;');
    ensureSchema(db);
    writeMode(db, mode);
    // The -wal does not move with the file.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    db.close();
  }
  for (const suffix of ['-wal', '-shm']) {
    rmSync(`${path}${suffix}`, { force: true });
  }
}

function renameIfThere(from: string, to: string): void {
  try {
    renameSync(from, to);
  } catch (err) {
    if ((err as { code?: string }).code !== 'ENOENT') {
      throw err;
    }
  }
}

/**
 * Move the damaged queue at `path` aside and put a fresh one with its install mode in its
 * place. `seen` is the {@link queueFileId} taken BEFORE the failing open: when the file there
 * is another one by now, somebody else already recovered and nothing is touched.
 *
 * Any number of processes meet the damage at once, so this runs under a lock, compares the
 * file again once it holds it, and replaces `path` in one rename: another process opens either
 * the damaged file or the finished new one, never a missing or half-made one (it would create
 * its own there, and the events it queued would be lost). Throws when the files cannot be
 * moved, or the lock is still held after `waitMs`.
 */
export function recoverQueue(
  path: string,
  seen: string | null,
  { agentType = '_', waitMs = RECOVERY_WAIT_MS }: { agentType?: string; waitMs?: number } = {},
): void {
  const alreadyReplaced = () => seen === null || queueFileId(path) !== seen;
  if (alreadyReplaced()) {
    return;
  }
  withRecoveryLock(path, waitMs, () => {
    if (alreadyReplaced()) {
      return;
    }
    const { events, mode } = salvage(path);
    const replacement = replacementPath(path);
    buildQueue(replacement, mode);
    const aside = `${path}.corrupt-${Date.now()}`;
    // The siblings first: a stale -wal must never stand beside a fresh queue.db.
    for (const suffix of ['-wal', '-shm']) {
      renameIfThere(`${path}${suffix}`, `${aside}${suffix}`);
    }
    try {
      linkSync(path, aside);
    } catch {
      renameSync(path, aside); // no hard links on this filesystem: a short gap instead
    }
    renameSync(replacement, path);
    log('error', 'queue.corrupt_moved_aside', { events, mode, path: aside });
    if (events !== 0) {
      recordDrop(agentType, events ?? 'unknown');
    }
  });
}

/** {@link openQueueReader} for the processes that deliver: a damaged queue is recovered. */
export function openQueueReaderRecovering(path: string): QueueReader {
  const seen = queueFileId(path);
  try {
    return openQueueReader(path);
  } catch (err) {
    if (!isCorrupt(err)) {
      throw err;
    }
    recoverQueue(path, seen);
    return openQueueReader(path);
  }
}

/** What a recovery leaves besides the kept copies: its lock file, and debris of a killed one. */
export function recoveryDebris(path = queuePath()): string[] {
  const replacement = replacementPath(path);
  return [recoveryLockPath(path), replacement, `${replacement}-wal`, `${replacement}-shm`];
}

/** Damaged queue files kept by {@link recoverQueue}, siblings included. */
export function corruptQueueFiles(path = queuePath()): string[] {
  try {
    return readdirSync(dirname(path))
      .filter((name) => name.startsWith(`${basename(path)}.corrupt-`))
      .sort()
      .map((name) => join(dirname(path), name));
  } catch {
    return [];
  }
}
