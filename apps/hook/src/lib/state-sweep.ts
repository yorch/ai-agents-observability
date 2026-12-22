import { readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Delete the `*.json` cursors in `dir` that have not been written to for `days`.
 *
 * A cursor outlives its session's end on purpose: a session can be resumed, and one
 * that lost its cursor would re-read its file from the top. Without a sweep, though,
 * the directory grows one small file per session forever. Call it ONLY when a session
 * has no cursor yet, so it is one readdir per session, never per turn and never on the
 * tool hot path. Best-effort throughout: a cursor we fail to delete is clutter, not a
 * failure worth surfacing.
 */
export function pruneStaleCursors(dir: string, days = 14): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // directory does not exist yet
  }
  const cutoff = Date.now() - days * DAY_MS;
  for (const name of names) {
    if (!name.endsWith('.json')) {
      continue;
    }
    const p = join(dir, name);
    try {
      if (statSync(p).mtimeMs < cutoff) {
        rmSync(p, { force: true });
      }
    } catch {
      // vanished between readdir and stat, or not ours to remove
    }
  }
}
