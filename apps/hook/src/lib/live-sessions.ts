import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { log } from './log';
import { agentStateRoot } from './paths';

// Which sessions this machine has captured live, and since when.
//
// `aiot import` synthesizes a session's events from the agent's own files. Its ids are
// deterministic, so importing twice is a no-op, but most LIVE events have random ids
// and capture-time timestamps: importing a session that was also captured live would
// store a second copy of it, and session totals only ever add up. The server cannot
// tell the two apart, so the hook leaves a note here and import leaves out what the
// hooks already sent.
//
// The tool hooks leave no note (they do no file work), so when capture starts in the middle
// of a turn (hooks just installed, or resumed) the first note is written by a later hook and
// would leave the tool calls captured before it to be imported again. That hook looks for them
// in the queue (firstQueuedToolTs). The ones already delivered by then are gone from there: a
// resident install delivers every few seconds, so there such a turn can still be counted twice.
//
// One tiny file per session, never swept: agents keep their history for months, and a
// forgotten session is one that can be double-counted. `purge-local` removes them.

function ledgerPath(agentType: string, sessionId: string): string {
  return join(agentStateRoot(), 'live-sessions', agentType.toLowerCase(), sessionId);
}

/**
 * Note that `sessionId` is captured live from `since` (epoch ms) on. The first note
 * wins; for every later hook this is one failed exclusive create. Not for the
 * tool-lifecycle hooks, which do no file work. Never throws.
 */
export function noteLiveSession(agentType: string, sessionId: string, since: number): void {
  const path = ledgerPath(agentType, sessionId);
  const write = () =>
    writeFileSync(path, new Date(since).toISOString(), { flag: 'wx', mode: 0o600 });
  try {
    try {
      write();
    } catch (err) {
      if ((err as { code?: unknown }).code !== 'ENOENT') {
        throw err;
      }
      mkdirSync(dirname(path), { mode: 0o700, recursive: true });
      write();
    }
  } catch (err) {
    if ((err as { code?: unknown }).code !== 'EEXIST') {
      log('warn', 'hook.live_session.note_failed', { message: (err as Error).message });
    }
  }
}

/** Does this machine have a note of the session yet? */
export function hasLiveNote(agentType: string, sessionId: string): boolean {
  return existsSync(ledgerPath(agentType, sessionId));
}

/**
 * When the oldest tool call of a session still in the queue was captured (epoch ms), or null.
 * Reads the queue until it finds one, so only for a session without a note. Only tool events:
 * the ts of a turn read from a transcript is when the turn happened, not when it was captured.
 * Never throws.
 */
export function firstQueuedToolTs(db: Database, sessionId: string): number | null {
  try {
    const row = db
      .query<{ ts: string }, [string]>(
        `SELECT ts FROM events_queue
         WHERE instr(payload_json, ?1) > 0
           AND json_extract(payload_json, '$.session_id') = ?1
           AND json_extract(payload_json, '$.event_type') IN ('PreToolUse', 'PostToolUse')
         ORDER BY ts LIMIT 1`,
      )
      .get(sessionId);
    const ts = row ? Date.parse(row.ts) : Number.NaN;
    return Number.isNaN(ts) ? null : ts;
  } catch (err) {
    log('warn', 'hook.live_session.scan_failed', { message: (err as Error).message });
    return null;
  }
}

/** When live capture of a session began (ISO), or null when this machine has no note of it. */
export function liveSince(agentType: string, sessionId: string): string | null {
  try {
    const text = readFileSync(ledgerPath(agentType, sessionId), 'utf8');
    // An empty file is a note whose write was cut off: live since we cannot say when,
    // so treat all of it as captured.
    return Number.isNaN(Date.parse(text)) ? new Date(0).toISOString() : text;
  } catch {
    return null;
  }
}
