import type { Event } from '@ai-agents-observability/schemas';

import { listSessionFiles, listSubagentFiles, subagentIdFromPath } from './claude-projects';
import { filterImportedEvents } from './import-events';
import type { HistoricalSession, ImportSource } from './import-source';
import { createSynthCtx, entryToEvents, noteSkippedEntry } from './import-synth';
import { sessionUuid } from './session-id';
import { parseSessionFile } from './transcript-parser';

/** One transcript's events: a session's own (`agentId` null) or one of its subagents'. */
async function fileEvents(
  path: string,
  sessionId: string,
  agentId: string | null,
  since: Date | null,
): Promise<Event[]> {
  const ctx = createSynthCtx(sessionId, process.cwd(), null, agentId);
  const events: Event[] = [];
  for await (const entry of parseSessionFile(path)) {
    if (entry.sessionId) {
      ctx.sessionId = sessionUuid('CLAUDE_CODE', entry.sessionId);
    }
    if (entry.cwd) {
      ctx.cwd = entry.cwd;
    }
    if (entry.version) {
      ctx.version = entry.version;
    }
    if (since && entry.timestamp && new Date(entry.timestamp) < since) {
      noteSkippedEntry(entry, ctx);
      continue;
    }
    events.push(...entryToEvents(entry, ctx));
  }
  return events;
}

export const claudeImportSource: ImportSource = {
  agent: 'claude-code',
  discover() {
    return listSessionFiles().map((file): HistoricalSession => {
      const sessionId = sessionUuid('CLAUDE_CODE', file.sessionId);
      return {
        async events(since) {
          const events = await fileEvents(file.path, sessionId, null, since);
          // Events only: a subagent's transcript is not uploaded.
          for (const path of listSubagentFiles(file.path)) {
            events.push(...(await fileEvents(path, sessionId, subagentIdFromPath(path), since)));
          }
          return filterImportedEvents(events, since);
        },
        nativeSessionId: file.sessionId,
        prepareTranscript: () => ({ path: file.path }),
        sessionId,
      };
    });
  },
  // A turn has the same id and ts from either path (lib/claude-turns.ts), so the
  // server drops the repeat, and one the hooks missed is filled in.
  importsBesideLive: (event, liveSince) => event.event_type === 'Stop' || event.ts < liveSince,
};
