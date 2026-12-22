import type { Event } from '@ai-agents-observability/schemas';

import { getIngestBaseUrl } from '../lib/config';
import { loadHookToken } from '../lib/identity';
import { keepEvents } from '../lib/import-events';
import { AuthError, checkServerReady, postEventBatch, uploadTranscript } from '../lib/import-ship';
import {
  type HistoricalSession,
  IMPORT_AGENTS,
  type ImportAgent,
  type ImportSource,
  importSource,
} from '../lib/import-source';
import { readMode, withLease } from '../lib/lease';
import { liveSince } from '../lib/live-sessions';
import { log } from '../lib/log';
import { queuePath } from '../lib/paths';
import { openQueueReaderRecovering } from '../lib/queue-recovery';
import { drainPass } from './drain';

const BATCH_SIZE = 100;

export type ImportOptions = {
  agent: ImportAgent;
  dryRun: boolean;
  includeLive: boolean;
  noTranscripts: boolean;
  quiet: boolean;
  sessionId: string | null;
  since: Date | null;
};

const IMPORT_HELP = `aiot import [options]

Import historical coding-agent sessions into the observability server. Running the
same import twice is safe: imported events have fixed ids and the server drops repeats.

Sessions the hooks captured live are recognised by a note the hook leaves on this
machine, and what was captured is left out. A session captured before that note existed
(older aiot versions), on another machine, or before \`purge-local\` is NOT recognised:
importing it counts its events a second time. Use --since or --session to avoid those.

Options:
  --agent <name>          claude-code (default), codex, opencode, pi, or omp
  --since <YYYY-MM-DD>    Only import events on or after this date
  --session <id>          Import only this native or normalized session ID
  --include-live          Import live-captured sessions in full (counts them twice)
  --no-transcripts        Import events only; skip transcript uploads
  --dry-run               Parse and count; do not POST anything (no auth required)
  --quiet                 Suppress per-session output
  -h, --help              Show this help

Configuration:
  aiot config set ingest-url <url>
  INGEST_BASE_URL overrides the persisted ingest URL.

Source overrides:
  CLAUDE_PROJECTS_DIR, CODEX_HOME, OPENCODE_DATA, PI_HOME, OMP_HOME

Requires \`aiot login\` first (except --dry-run).`;

function parseImportArgs(args: string[]): ImportOptions | 'help' | 'error' {
  if (args.includes('-h') || args.includes('--help')) {
    return 'help';
  }

  let agent: ImportAgent = 'claude-code';
  let dryRun = false;
  let includeLive = false;
  let noTranscripts = false;
  let quiet = false;
  let sessionId: string | null = null;
  let since: Date | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg) {
      continue;
    }
    if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--include-live') {
      includeLive = true;
    } else if (arg === '--no-transcripts') {
      noTranscripts = true;
    } else if (arg === '--quiet') {
      quiet = true;
    } else if (arg === '--agent') {
      const value = args[++i];
      if (!value || !IMPORT_AGENTS.includes(value as ImportAgent)) {
        process.stderr.write(`Error: --agent must be one of: ${IMPORT_AGENTS.join(', ')}\n`);
        return 'error';
      }
      agent = value as ImportAgent;
    } else if (arg.startsWith('--agent=')) {
      const value = arg.slice('--agent='.length);
      if (!IMPORT_AGENTS.includes(value as ImportAgent)) {
        process.stderr.write(`Error: --agent must be one of: ${IMPORT_AGENTS.join(', ')}\n`);
        return 'error';
      }
      agent = value as ImportAgent;
    } else if (arg === '--since') {
      const value = args[++i];
      if (!value || value.startsWith('-')) {
        process.stderr.write('Error: --since requires a date argument (YYYY-MM-DD)\n');
        return 'error';
      }
      const parsed = new Date(value);
      if (Number.isNaN(parsed.getTime())) {
        process.stderr.write(`Error: invalid --since date: ${value}\n`);
        return 'error';
      }
      since = parsed;
    } else if (arg === '--session') {
      const value = args[++i];
      if (!value || value.startsWith('-')) {
        process.stderr.write('Error: --session requires an ID argument\n');
        return 'error';
      }
      sessionId = value;
    }
  }

  return { agent, dryRun, includeLive, noTranscripts, quiet, sessionId, since };
}

/** Leave out what the hooks already sent for a session captured live on this machine. */
function withoutLive(source: ImportSource, events: Event[]): Event[] {
  const first = events[0];
  const since = first ? liveSince(first.agent_type, first.session_id) : null;
  if (since === null) {
    return events;
  }
  return keepEvents(
    events,
    (event) => source.importsBesideLive?.(event, since) ?? event.ts < since,
  );
}

// A drainer holds the lease for at most DRAIN_CAP_MS (120s); wait that out.
const LEASE_WAIT_MS = 150_000;

/**
 * Import uploads transcripts directly, so it takes the `transcripts` lease: the
 * resident shipper or a drainer uploading the same session at the same moment would
 * do the same redaction and upload twice, and an unchunked import body landing
 * mid-assembly of a chunked upload is a sequence the server route was never
 * specified for. (The import itself POSTs each transcript in ONE request, so it
 * cannot interleave chunks with itself.) Dry runs and help ship nothing and skip it.
 *
 * The lease can be lost (suspend, a clock step); the loop stops at the next session
 * boundary when it is, rather than carrying on beside whoever took over.
 */
export async function runImport(args: string[]): Promise<number> {
  const rest = args.slice(1);
  if (rest.includes('--dry-run') || rest.includes('-h') || rest.includes('--help')) {
    return runImportUnlocked(args);
  }
  const queue = openQueueReaderRecovering(queuePath());
  try {
    const leased = await withLease(queue.db, 'import', (lease) => runImportUnlocked(args, lease), {
      waitMs: LEASE_WAIT_MS,
    });
    if (!leased.held) {
      process.stderr.write(
        'Error: another aiot process is delivering data (the lease is held). Try again shortly.\n',
      );
      return 1;
    }
    // In on-demand mode nothing is running to pick up what accumulated while the
    // import held the transcripts lease: a drainer spawned by a hook in that time
    // delivered the events but had to leave the transcripts to us. One pass now.
    if (readMode(queue.db) === 'on-demand') {
      try {
        await drainPass();
      } catch (err) {
        log('warn', 'import.post_drain_failed', { message: (err as Error).message });
      }
    }
    return leased.value;
  } finally {
    queue.close();
  }
}

async function runImportUnlocked(
  args: string[],
  lease?: { check(): boolean; signal: AbortSignal },
): Promise<number> {
  const parsed = parseImportArgs(args.slice(1));
  if (parsed === 'help') {
    process.stdout.write(`${IMPORT_HELP}\n`);
    return 0;
  }
  if (parsed === 'error') {
    return 1;
  }
  const opts = parsed;
  let ingestBaseUrl: string | null = null;
  if (!opts.dryRun) {
    try {
      ingestBaseUrl = getIngestBaseUrl();
    } catch (err) {
      process.stderr.write(`Configuration error: ${(err as Error).message}\n`);
      return 1;
    }
  }
  const jwt = opts.dryRun ? null : loadHookToken();
  if (!jwt && !opts.dryRun) {
    process.stderr.write('Not authenticated. Run `aiot login` first.\n');
    return 1;
  }

  if (!opts.dryRun) {
    const ready = await checkServerReady(ingestBaseUrl as string);
    if (!ready.ok) {
      process.stderr.write(`Error: ${ready.message}\n`);
      return 1;
    }
  }

  const source = importSource(opts.agent);
  if (!source) {
    process.stderr.write(`Historical import is not supported for ${opts.agent}.\n`);
    return 1;
  }

  let sessions: HistoricalSession[];
  try {
    sessions = source
      .discover()
      .filter(
        (session) =>
          !opts.sessionId ||
          session.nativeSessionId === opts.sessionId ||
          session.sessionId === opts.sessionId,
      );
  } catch (err) {
    process.stderr.write(`Cannot discover ${opts.agent} sessions: ${(err as Error).message}\n`);
    return 1;
  }

  if (sessions.length === 0) {
    if (!opts.quiet) {
      process.stdout.write(`No ${opts.agent} sessions found.\n`);
    }
    return 0;
  }
  if (!opts.quiet) {
    process.stdout.write(`Discovered ${sessions.length} ${opts.agent} session candidate(s).\n`);
  }

  let totalAccepted = 0;
  let totalDeduped = 0;
  let totalErrors = 0;
  let totalLive = 0;
  let totalRejected = 0;
  let totalSessions = 0;
  let totalTranscripts = 0;

  for (const session of sessions) {
    if (lease && !lease.check()) {
      process.stderr.write('Error: lost the delivery lease; stopping. Re-run `aiot import`.\n');
      return 1;
    }
    try {
      const all = await session.events(opts.since);
      if (all.length === 0) {
        continue;
      }
      const events = opts.includeLive ? all : withoutLive(source, all);
      const live = all.length - events.length;
      totalLive += live;
      totalSessions += 1;
      let sessionAccepted = 0;
      let sessionDeduped = 0;
      let sessionRejected = 0;

      if (opts.dryRun) {
        sessionAccepted = events.length;
      } else {
        const pending: Event[] = [...events];
        while (pending.length > 0) {
          const batch = pending.splice(0, BATCH_SIZE);
          const result = await postEventBatch(
            batch,
            jwt as string,
            ingestBaseUrl as string,
            lease?.signal,
          );
          sessionAccepted += result.accepted;
          sessionDeduped += result.deduped;
          sessionRejected += result.rejected;
        }
      }

      totalAccepted += sessionAccepted;
      totalDeduped += sessionDeduped;
      totalRejected += sessionRejected;

      let transcriptStatus = 'skipped';
      if (!opts.noTranscripts && !opts.dryRun && jwt) {
        const prepared = session.prepareTranscript();
        if (prepared) {
          try {
            const result = await uploadTranscript(
              session.sessionId,
              prepared.path,
              jwt,
              ingestBaseUrl as string,
              lease?.signal,
            );
            if (!result.ok && result.reason === 'aborted') {
              process.stderr.write(
                'Error: lost the delivery lease mid-upload; stopping. Re-run `aiot import`.\n',
              );
              return 1;
            }
            if (result.ok) {
              transcriptStatus = `ok (${result.bytes} bytes)`;
              totalTranscripts += 1;
            } else {
              transcriptStatus = `${result.reason}: ${result.message}`;
            }
          } finally {
            prepared.cleanup?.();
          }
        }
      }

      if (!opts.quiet) {
        const eventSummary = opts.dryRun
          ? `would import ${sessionAccepted}`
          : `accepted=${sessionAccepted} deduped=${sessionDeduped} rejected=${sessionRejected}`;
        const liveSummary = live > 0 ? ` captured-live=${live}` : '';
        process.stdout.write(
          `  ${session.sessionId}  events: ${eventSummary}${liveSummary}  transcript: ${transcriptStatus}\n`,
        );
      }
    } catch (err) {
      if (lease?.signal.aborted) {
        // The lease was lost under an in-flight POST: stop cleanly, not as a
        // per-session "WARNING".
        process.stderr.write(
          'Error: lost the delivery lease mid-import; stopping. Re-run `aiot import`.\n',
        );
        return 1;
      }
      if (err instanceof AuthError) {
        process.stderr.write(`Authentication error: ${(err as Error).message}\n`);
        return 1;
      }
      totalErrors += 1;
      if (!opts.quiet) {
        process.stderr.write(`  WARNING: ${session.sessionId} — ${(err as Error).message}\n`);
      }
    }
  }

  if (!opts.quiet) {
    if (opts.dryRun) {
      process.stdout.write(
        `\nDry run complete. Would import ${totalAccepted} events from ${totalSessions} sessions.\n`,
      );
    } else {
      process.stdout.write(
        `\nImport complete: ${totalAccepted} accepted, ${totalDeduped} deduped, ${totalRejected} rejected, ${totalTranscripts} transcripts uploaded.\n`,
      );
    }
    if (totalLive > 0) {
      process.stdout.write(`${totalLive} events left out: the hooks already captured them live.\n`);
    }
    if (totalErrors > 0) {
      process.stdout.write(`${totalErrors} session(s) had errors (see warnings above).\n`);
    }
  }

  return 0;
}
