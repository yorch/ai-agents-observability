import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';

import type { Event } from '@ai-agents-observability/schemas';

import { log } from './log';
import { telemetryHome } from './paths';
import { deterministicEventId } from './uuid5';

/**
 * A durable count of events the hook lost (queue locked past the retry budget or impossible to
 * open, unusable stdin, a damaged queue moved aside), kept OUTSIDE the SQLite queue (which is
 * exactly what was failing when the drop happened).
 *
 * File: `<AIOT_HOME>/drops.log`, one line per drop: `<iso ts>\t<agent_type>\t<events>\n`.
 *  - Writing is ONE `O_APPEND` write of a line far below PIPE_BUF, so concurrent hooks never
 *    interleave or lose each other's lines and need no lock.
 *  - Taking is one atomic `rename` to a private name, so of N hooks that see the file exactly
 *    one gets it. A writer that opened the file just before the rename lands its line in the
 *    taken file; if the taker has already read it, that one line is lost (a window of
 *    microseconds; measured at 0.14-0.5% of lines under a deliberately hostile 4-writer x
 *    6-taker overlap, never double-counted). A hook killed between the rename and the enqueue of
 *    the report loses the taken counts too, and its `.taken.*` file is adopted by
 *    {@link sweepOrphanedDrops} once it is {@link ORPHAN_AGE_MS} old. Accepted: this is a
 *    visibility signal, not an audit log.
 *  - Only REAL losses are recorded (the caller skips cursor-protected batches).
 *  - The file is capped at {@link MAX_BYTES}. Past it a `<ts>\t<agent>\t+` SATURATION line is
 *    appended instead (a few of them, then nothing), and the report carries `saturated: true`,
 *    so a capped count reads as "at least", never as exact. {@link restoreDrops} obeys the same
 *    cap.
 *  - Every function here is total: nothing throws, a hook always exits 0.
 *  - The happy path costs ONE `stat` ({@link hasPendingDrops}).
 */
const FILE = 'drops.log';
/** Stop recording past this size (about 20k drops): the file must not grow without bound. */
export const MAX_BYTES = 1024 * 1024;
/** Room beyond the cap for saturation marker lines only (about 80 of them). */
const SATURATION_SLACK_BYTES = 4096;
/** The count column of a saturation line: "more than recorded here". */
const SATURATED = '+';
/** A `.taken.*` file this old belongs to a hook that died; nobody is about to finish it. */
export const ORPHAN_AGE_MS = 60_000;

export const DROP_EVENT_TYPE = 'HookEventsDropped';

function dropsPath(): string {
  return `${telemetryHome()}/${FILE}`;
}

/**
 * Record that `events` events of `agentType` were dropped at `ts`. An `unknown` number (a
 * damaged queue moved aside) is written as a saturation line: "at least". Never throws.
 */
export function recordDrop(agentType: string, events: number | 'unknown', ts = new Date()): void {
  try {
    const path = dropsPath();
    const size = statSync(path, { throwIfNoEntry: false })?.size ?? 0;
    const saturating = size >= MAX_BYTES;
    if (saturating && size >= MAX_BYTES + SATURATION_SLACK_BYTES) {
      return; // the file already carries saturation lines; stay bounded
    }
    const line = `${ts.toISOString()}\t${agentType.replace(/[\t\n]/g, '_')}\t${saturating || events === 'unknown' ? SATURATED : events}\n`;
    try {
      appendFileSync(path, line, { mode: 0o600 });
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') {
        throw err;
      }
      mkdirSync(telemetryHome(), { mode: 0o700, recursive: true });
      appendFileSync(path, line, { mode: 0o600 });
    }
  } catch (err) {
    log('error', 'hook.drops.record_failed', { message: (err as Error).message });
  }
}

/** True when drops are waiting to be reported. One stat, no read. Never throws. */
export function hasPendingDrops(): boolean {
  try {
    return (statSync(dropsPath(), { throwIfNoEntry: false })?.size ?? 0) > 0;
  } catch {
    return false;
  }
}

export type DropReport = {
  /** Events dropped, summed over every recorded line. */
  count: number;
  firstAt: string;
  lastAt: string;
  byAgent: Record<string, number>;
  /** `count` is a lower bound: the file hit its cap, or a damaged queue could not be counted. */
  saturated: boolean;
  /** The taken lines exactly as recorded, for {@link restoreDrops}. */
  raw: string;
  /** The private file holding them. */
  takenPath: string;
};

/**
 * Atomically take everything recorded so far. Null when there is nothing (or another hook
 * took it first). The caller must then {@link finishDrops} or {@link restoreDrops}.
 */
export function takeDrops(): DropReport | null {
  try {
    sweepOrphanedDrops();
    const takenPath = `${dropsPath()}.taken.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      renameSync(dropsPath(), takenPath);
    } catch {
      return null; // nothing recorded, or another hook won the rename
    }
    const raw = readFileSync(takenPath, 'utf8');
    let count = 0;
    let firstAt = '';
    let lastAt = '';
    let saturated = false;
    const byAgent: Record<string, number> = {};
    for (const line of raw.split('\n')) {
      const [ts, agent, n] = line.split('\t');
      const atLeast = n === SATURATED;
      const events = atLeast ? 0 : Number.parseInt(n ?? '', 10);
      // A torn or foreign line is skipped, never fatal.
      if (
        !ts ||
        !agent ||
        !Number.isFinite(events) ||
        (events <= 0 && !atLeast) ||
        Number.isNaN(Date.parse(ts))
      ) {
        continue;
      }
      if (atLeast) {
        saturated = true;
      } else {
        count += events;
        byAgent[agent] = (byAgent[agent] ?? 0) + events;
      }
      if (firstAt === '' || ts < firstAt) {
        firstAt = ts;
      }
      if (ts > lastAt) {
        lastAt = ts;
      }
    }
    if (count === 0 && !saturated) {
      unlinkSync(takenPath);
      return null;
    }
    return { byAgent, count, firstAt, lastAt, raw, saturated, takenPath };
  } catch (err) {
    log('error', 'hook.drops.take_failed', { message: (err as Error).message });
    return null;
  }
}

/** The report was queued: forget the taken file. */
export function finishDrops(report: DropReport): void {
  try {
    unlinkSync(report.takenPath);
  } catch {
    // gone already
  }
}

/** The report could NOT be queued: put the lines back so the next hook reports them. */
export function restoreDrops(report: DropReport): void {
  try {
    appendFileSync(dropsPath(), fitToCap(report.raw), { mode: 0o600 });
    unlinkSync(report.takenPath);
  } catch (err) {
    log('error', 'hook.drops.restore_failed', { message: (err as Error).message });
  }
}

/**
 * `raw` trimmed so appending it cannot take drops.log past {@link MAX_BYTES}: whole lines
 * while they fit, then one saturation line, so the overflow is flagged and not silent.
 */
function fitToCap(raw: string): string {
  const size = statSync(dropsPath(), { throwIfNoEntry: false })?.size ?? 0;
  const room = MAX_BYTES - size;
  if (Buffer.byteLength(raw) <= room) {
    return raw;
  }
  const marker = `${new Date().toISOString()}\t_\t${SATURATED}\n`;
  let kept = '';
  let used = Buffer.byteLength(marker);
  for (const line of raw.split('\n')) {
    if (line === '') {
      continue;
    }
    const bytes = Buffer.byteLength(line) + 1;
    if (used + bytes > room) {
      break;
    }
    kept += `${line}\n`;
    used += bytes;
  }
  return kept + marker;
}

/**
 * Adopt `drops.log.taken.*` files left by a hook that was killed between its take and its
 * finish/restore (or whose restore append failed). Each file older than {@link ORPHAN_AGE_MS}
 * is claimed by an atomic rename (so two sweepers cannot both take it), its lines appended
 * back to drops.log under the cap, and the claim removed. A crash after the claim leaves a
 * fresh `.taken.*` name that the next sweep finds again. Never throws.
 */
export function sweepOrphanedDrops(now = Date.now()): number {
  let adopted = 0;
  try {
    const dir = telemetryHome();
    const prefix = `${FILE}.taken.`;
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(prefix)) {
        continue;
      }
      const path = `${dir}/${name}`;
      try {
        const st = statSync(path, { throwIfNoEntry: false });
        if (!st || now - st.mtimeMs < ORPHAN_AGE_MS) {
          continue;
        }
        const claim = `${dropsPath()}.taken.${process.pid}.${randomBytes(4).toString('hex')}`;
        renameSync(path, claim); // atomic: only one sweeper gets it
        appendFileSync(dropsPath(), fitToCap(readFileSync(claim, 'utf8')), { mode: 0o600 });
        unlinkSync(claim);
        adopted += 1;
      } catch {
        // lost the race, or unreadable: leave it for the next sweep
      }
    }
  } catch {
    // no home yet
  }
  return adopted;
}

/** Remove drops.log and every `.taken.*` sibling (aiot purge-local). Never throws. */
export function purgeDrops(): void {
  try {
    const dir = telemetryHome();
    for (const name of readdirSync(dir)) {
      if (name === FILE || name.startsWith(`${FILE}.taken.`)) {
        try {
          unlinkSync(`${dir}/${name}`);
        } catch {
          // gone already
        }
      }
    }
  } catch {
    // no home
  }
}

/**
 * The one synthetic event reporting `report`, shaped like `base` (a real event of this very
 * hook run, so session, client, identity and agent are the ones ingest already accepts).
 * Its id is derived from the taken lines, so reporting the same lines twice is a no-op.
 */
export function dropReportEvent(base: Event, report: DropReport, now = new Date()): Event {
  return {
    agent_type: base.agent_type,
    client: base.client,
    event_id: deterministicEventId(`hook-drops:${report.raw}`),
    event_type: DROP_EVENT_TYPE,
    metadata: {
      dropped_by_agent: report.byAgent,
      dropped_events: report.count,
      ...(report.saturated ? { saturated: true } : {}),
      first_dropped_at: report.firstAt,
      last_dropped_at: report.lastAt,
    },
    redaction_flags: [],
    schema_version: 1,
    session_context: base.session_context,
    session_id: base.session_id,
    tool: null,
    ts: now.toISOString(),
    user_id_claim: base.user_id_claim,
  };
}
