import { Database } from 'bun:sqlite';
import { existsSync, readdirSync, renameSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

import { recordDrop } from './drop-counter';
import { type InstallMode, readMode, writeMode } from './lease';
import { log } from './log';
import { queuePath } from './paths';
import { openQueue } from './queue';
import { openQueueReader, type QueueReader, queueFileId } from './queue-reader';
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

/**
 * Move the damaged queue at `path` aside and create a fresh one with its install mode.
 * `seen` is the {@link queueFileId} taken BEFORE the failing open: when the file there is
 * another one by now, somebody else already recovered and nothing is touched. Throws when
 * the files cannot be moved.
 */
export function recoverQueue(path: string, seen: string | null, agentType = '_'): void {
  if (seen === null || queueFileId(path) !== seen) {
    return;
  }
  const { events, mode } = salvage(path);
  const aside = `${path}.corrupt-${Date.now()}`;
  // The siblings first: a stale -wal must never stand beside a fresh queue.db.
  for (const suffix of ['-wal', '-shm', '']) {
    try {
      renameSync(`${path}${suffix}`, `${aside}${suffix}`);
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') {
        throw err;
      }
    }
  }
  log('error', 'queue.corrupt_moved_aside', { events, mode, path: aside });
  if (events !== 0) {
    recordDrop(agentType, events ?? 'unknown');
  }
  const queue = openQueue(path);
  try {
    writeMode(queue.db, mode);
  } finally {
    queue.close();
  }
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
