import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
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
