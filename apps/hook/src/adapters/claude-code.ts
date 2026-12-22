import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import type { Event } from '@ai-agents-observability/schemas';

import { listSubagentFiles, subagentIdFromPath } from '../lib/claude-projects';
import {
  type AssistantTurn,
  isAssistantEntry,
  isTranscriptEntry,
  type NumberedTurn,
  type OpenCall,
  type RejectedCall,
  RejectionReader,
  subagentMetadata,
  TurnGrouper,
  toolUseIdsMetadata,
} from '../lib/claude-turns';
import { dirExists, homeDir, mergeOwnedHooks, removeOwnedHooks } from '../lib/config-wire';
import { deferCommit } from '../lib/deferred-commit';
import { rejectedToolEvent } from '../lib/import-synth';
import { log } from '../lib/log';
import { agentStateDir } from '../lib/paths';
import {
  buildClaudeToolInfo,
  CLAUDE_KNOWN_KEYS,
  type ClaudeCodeHookPayload,
  enrichClaudeMetadata,
  HOOK_KIND_TO_EVENT_TYPE,
  type HookKind,
} from '../lib/payload';
import { NIL_UUID } from '../lib/session-id';
import { pruneStaleCursors } from '../lib/state-sweep';
import { readLinesWindow, readNewLines, safeJsonLine } from '../lib/tail-read';
import type { ConformantEvent, HookAdapter, RemoveOutcome, TailChunk } from './index';
import { createStdinHookAdapter } from './stdin-hook-factory';

// Claude Code adapter — the first HookAdapter implementation, and (since P12-003)
// the first caller of the stdin-hook factory. The Claude-specific pieces live in
// lib/payload.ts; everything here is configuration — plus the per-turn usage read
// below (P14-003).

const HOOK_KINDS = Object.keys(HOOK_KIND_TO_EVENT_TYPE) as HookKind[];

// Maps CLI arg kind (kebab-case) to the PascalCase event name Claude Code
// expects as a key in ~/.claude/settings.json. Written out as its own literal, NOT
// aliased to HOOK_KIND_TO_EVENT_TYPE: they are two different namespaces that
// mostly agree (PostToolUseFailure maps to a canonical PostToolUse). Remapping a kind's canonical EventType (say `stop` →
// SessionEnd) must not silently rewrite the settings key we ask Claude Code to
// register, which would stop the hook firing at all.
const HOOK_KIND_TO_SETTINGS_KEY: Record<HookKind, string> = {
  notification: 'Notification',
  'post-tool-use': 'PostToolUse',
  'post-tool-use-failure': 'PostToolUseFailure',
  'pre-compact': 'PreCompact',
  'pre-tool-use': 'PreToolUse',
  'session-end': 'SessionEnd',
  'session-start': 'SessionStart',
  stop: 'Stop',
  'subagent-stop': 'SubagentStop',
  'user-prompt-submit': 'UserPromptSubmit',
};

// Exec form (command + args array) so Claude Code spawns the binary directly
// rather than routing through `sh -c`. This avoids shell word-splitting on
// binary paths that contain spaces, and eliminates any metacharacter injection
// surface regardless of the install location.
type HookEntry = { args: string[]; command: string; type: string };
type HookGroup = { hooks: HookEntry[] };

function renderSnippet(bin: string): string {
  const hooks: Record<string, HookGroup[]> = {};
  for (const kind of HOOK_KINDS) {
    hooks[HOOK_KIND_TO_SETTINGS_KEY[kind]] = [
      { hooks: [{ args: ['hook', kind], command: bin, type: 'command' }] },
    ];
  }
  return JSON.stringify({ hooks }, null, 2);
}

// ── Per-turn usage (P14-003) ──────────────────────────────────────────────────
//
// Claude Code's hook payload carries NO token usage — on any hook, including
// Stop. Until this existed, the only producer of an `llm` block for CLAUDE_CODE
// was the `import` subcommand, so a session captured live recorded $0 for its
// whole lifetime: no `llm` → NULL `events.cost_usd` → $0 `sessions.total_cost_usd`
// → $0 on every spend, run-rate and routing surface downstream.
//
// The usage is on disk the whole time: the Stop payload hands us
// `transcript_path`, and each `assistant` entry in that JSONL carries
// `message.usage`. This is the same side-channel trick Codex (rollout JSONL) and
// Gemini (per-call accumulator) already use, through the same `mapBatch` seam —
// Claude Code was simply the one adapter that never wired it up.
//
// TWO decisions here are load-bearing:
//
// 1. ONE Stop EVENT PER ASSISTANT TURN (one API message), not one per hook fire and
//    not one per transcript line: a message is written as a line per content block,
//    each repeating its full usage (lib/claude-turns.ts). Claude Code's Stop
//    hook fires once per user-prompt response cycle, which can span many assistant
//    turns; summing them into a single event would throw away the per-turn
//    granularity the whole point of this work is to capture.
//
// 2. THE EVENT ID AND ts COME FROM THE TRANSCRIPT ENTRY, via the shared
//    lib/claude-turns.ts, so they are IDENTICAL to what `import` synthesizes for
//    the same turn. That is what makes live capture and a later
//    `aiot import` of the same session safe: ingest dedupes on
//    `ON CONFLICT (event_id, ts) DO NOTHING`, so the second one is a no-op and
//    the cost is counted once. Without it the two paths mint different ids for
//    the same tokens and `sessions.total_cost_usd` — which accumulates and is
//    never recomputed — would drift permanently high.

/**
 * Per-session read cursor.
 *
 * `path` is part of it because an offset only means anything against the file it
 * was measured in; `turns` is the assistant-turn ordinal, carried across reads so
 * `turn_number` keeps counting from where the previous Stop left off. `messageIds`
 * are the last API messages read, so one whose lines straddle two reads is billed once.
 * `openCalls` are the tool calls read without their result, so a refusal that is written (or
 * read) later still finds its call.
 *
 * WHY HERE AND NOT THE SQLITE QUEUE. The queue (lib/queue.ts) is the transport's,
 * opened by `hook-entry` purely to append rows; adding a cursor table would put a
 * second statement inside the hot path's one write and give adapter state a home
 * outside `agentStateDir`. apps/hook/AGENTS.md is explicit that adapter working
 * state lives under `agentStateDir(<agent>)` so `purge-local` clears every agent's
 * state without naming any of them — that rule exists because per-session state
 * once survived a "delete all local telemetry data". Codex's rollout cursors and
 * Gemini's token accumulators are already there; this is the same kind of thing.
 */
type TurnCursor = {
  messageIds: string[];
  offset: number;
  openCalls: OpenCall[];
  path: string | null;
  turns: number;
};

function cursorDir(): string {
  return agentStateDir('claude-code');
}

/** A session's cursor file, or that of one of its subagents' transcripts. */
function cursorPath(key: string): string {
  return join(cursorDir(), `${key}.json`);
}

/**
 * Read the cursor for a session, or a zeroed one when there is none.
 *
 * A cursor recorded against a DIFFERENT file resets BOTH fields, not just the
 * offset: `turns` is an ordinal within one transcript, so carrying it onto
 * another file would number the same turn differently from `import` and break the
 * id/ordinal agreement the whole design rests on. Re-reading a file from 0 is
 * cheap in consequence — the ids are deterministic, so the re-read turns dedupe.
 *
 * So does a cursor without `messageIds`: an older version wrote it, counting every
 * transcript LINE as a turn, and its ordinal is wrong by that much.
 */
function readCursor(key: string, forPath: string): { cursor: TurnCursor; existed: boolean } {
  try {
    const parsed = JSON.parse(readFileSync(cursorPath(key), 'utf8'));
    if (
      parsed &&
      typeof parsed.offset === 'number' &&
      parsed.path === forPath &&
      Array.isArray(parsed.messageIds)
    ) {
      return {
        cursor: {
          messageIds: parsed.messageIds,
          offset: parsed.offset,
          openCalls: Array.isArray(parsed.openCalls) ? parsed.openCalls : [],
          path: forPath,
          turns: typeof parsed.turns === 'number' ? parsed.turns : 0,
        },
        existed: true,
      };
    }
  } catch {
    // no cursor yet, or an unreadable one — start from the top of the file
  }
  return {
    cursor: { messageIds: [], offset: 0, openCalls: [], path: forPath, turns: 0 },
    existed: false,
  };
}

function writeCursor(key: string, cursor: TurnCursor): void {
  const p = cursorPath(key);
  // 0o700/0o600 like every other per-session state dir: this holds session ids,
  // a local file path and token counts.
  mkdirSync(dirname(p), { mode: 0o700, recursive: true });
  writeFileSync(p, JSON.stringify(cursor), { encoding: 'utf8', mode: 0o600 });
}

/**
 * One turn as a Stop-typed event: deterministic id, the `llm` block, `tool_use_ids`,
 * and no transcript CONTENT (lib/claude-turns.ts). Shared by the Stop read and the
 * tails so a turn is the same row from whichever hook mints it.
 *
 * A subagent's turn (`agentId` set) belongs to the parent session but gets no
 * `turn_number`: the ordinal counts the main transcript's turns, and a second sequence
 * under the same session_id would make per-turn attribution mix the two.
 */
function mintTurn(
  template: ConformantEvent,
  turn: AssistantTurn,
  turnNumber: number,
  agentId: string | null = null,
): ConformantEvent {
  return {
    ...template,
    event_id: turn.eventId,
    llm: turn.llm,
    // Marks the derivation, matching what `import` writes, so the row reads
    // the same whichever path inserted it first. No transcript CONTENT is
    // copied here — see lib/claude-turns.ts.
    //
    // `tool_use_ids` is the P14-006 half: the ids of the calls THIS turn
    // issued, read off lines this Stop was already parsing for usage. It is
    // the only new information the linkage needs, and it costs no extra I/O
    // — which is why the linkage is derived here and not on the tool hooks,
    // where reading a file is forbidden (apps/hook/AGENTS.md).
    metadata: {
      ...template.metadata,
      source: 'claude-jsonl',
      ...subagentMetadata(agentId),
      ...toolUseIdsMetadata(turn.toolUseIds),
    },
    ts: turn.ts,
    ...(agentId === null ? { turn_number: turnNumber } : {}),
  } as ConformantEvent;
}

/**
 * A call the developer refused, as the PostToolUse no hook sends for it. Built from the Stop
 * template like the turns; ingest links it to its turn by `tool_use_id`.
 */
function mintRejection(
  template: ConformantEvent,
  call: RejectedCall,
  agentId: string | null = null,
): ConformantEvent {
  return {
    ...template,
    ...rejectedToolEvent(call),
    event_type: 'PostToolUse',
    metadata: { source: 'claude-jsonl', ...subagentMetadata(agentId) },
  } as ConformantEvent;
}

/** A turn this read is the first to see, so the one that has to emit it. */
type NewTurn = NumberedTurn & { turn: AssistantTurn };

function isNewTurn(added: NumberedTurn): added is NewTurn {
  return added.isNew && added.turn !== null;
}

/**
 * The turns appended since the last Stop, as Stop events.
 *
 * Returns null — "no batch, fall back to the plain single Stop" — for every
 * degraded case: no transcript path, an unknown session, a missing/locked/
 * unreadable file, or nothing new to read. That is the always-exit-0 rule applied
 * to money: a transcript we cannot read costs the turn its usage, never the turn
 * itself, and never the host agent.
 *
 * The read is INCREMENTAL. Stop fires once per response cycle, so re-reading the
 * whole transcript each time is O(n²) over a session — on a long one that is
 * megabytes of parsing per Stop, well past the hook's budget. Reading from the
 * stored byte offset makes the whole session O(n). The FIRST Stop of a session
 * does read the file from the top, and that is deliberate rather than an
 * oversight: the turn ordinal has to be counted from entry one for it to agree
 * with what `import` computes for the same session (and for a `--resume`d session
 * to continue the earlier file's numbering).
 */
function stopWithUsage(raw: Record<string, unknown>): ConformantEvent[] | null {
  let template: ConformantEvent;
  try {
    template = base.mapPayload('stop', raw);
  } catch {
    return null;
  }
  try {
    const transcriptPath = raw.transcript_path;
    if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) {
      return null;
    }
    // A nil session id means "unknown session": several of them would share one
    // cursor file and apply each other's offsets and ordinals.
    if (template.session_id === NIL_UUID) {
      return null;
    }

    const { cursor, existed } = readCursor(template.session_id, transcriptPath);
    if (!existed) {
      pruneStaleCursors(cursorDir());
    }
    const { lines, newOffset } = readNewLines(transcriptPath, cursor.offset);

    const grouper = new TurnGrouper(cursor.turns, cursor.messageIds);
    const rejections = new RejectionReader(cursor.openCalls);
    const rejected: ConformantEvent[] = [];
    const minted: NewTurn[] = [];
    for (const line of lines) {
      const entry = safeJsonLine(line);
      if (isTranscriptEntry(entry)) {
        rejected.push(...rejections.add(entry).map((call) => mintRejection(template, call)));
      }
      // A malformed line costs its own turn's usage and nothing else — the ordinal
      // does not advance for a line we could not read as an assistant entry, which
      // keeps live and import numbering in step (import skips it identically).
      if (!isAssistantEntry(entry)) {
        continue;
      }
      const added = grouper.add(entry);
      if (isNewTurn(added)) {
        minted.push(added);
      }
    }
    // Built only now: a turn collects its later lines' tool ids until the end.
    const events = minted.map((t) => mintTurn(template, t.turn, t.turnNumber));

    // Committed only once the events are QUEUED, not merely built. The old
    // comment here said "once the events exist", and that was the bug: existing
    // is not surviving. `hook-entry` calls this before it opens the queue and
    // before it enqueues, and both of those can fail (full disk, locked or
    // corrupt queue.db) and only log. The cursor was already past those lines,
    // so the next Stop read from the new offset and the turns were gone — along
    // with the `llm` block that is the only live source of Claude Code token
    // usage, leaving sessions.total_cost_usd permanently low and nothing to say
    // so. See lib/deferred-commit.ts.
    deferCommit('claude.cursor', () =>
      writeCursor(template.session_id, {
        messageIds: grouper.messageIdsThrough(grouper.count),
        offset: newOffset,
        openCalls: rejections.open,
        path: transcriptPath,
        turns: grouper.count,
      }),
    );
    // No new turns (a Stop with nothing appended since the last one) falls back to
    // the ordinary single Stop, so the session's end signal is never lost.
    if (events.length === 0) {
      return rejected.length > 0 ? [...rejected, template] : null;
    }
    return [...rejected, ...events];
  } catch (err) {
    log('warn', 'claude.usage.read_failed', { message: (err as Error).message });
    return null;
  }
}

// ── Auto-wire: detect / apply / remove ────────────────────────────────────────

const CLAUDE_CONFIG_DIR = () => join(homeDir(), '.claude');
const CLAUDE_SETTINGS_PATH = () => join(CLAUDE_CONFIG_DIR(), 'settings.json');
// Ownership is structural (lib/config-wire.ts isOwnedHook), not a substring.

function detectClaudeCode(): boolean {
  return dirExists(CLAUDE_CONFIG_DIR());
}

function applyClaudeCode(bin: string): string | null {
  const settingsPath = CLAUDE_SETTINGS_PATH();
  try {
    // Build our hook entries (same shape as renderSnippet, but as an object).
    const ourHooks: Record<string, HookGroup[]> = {};
    for (const kind of HOOK_KINDS) {
      ourHooks[HOOK_KIND_TO_SETTINGS_KEY[kind]] = [
        { hooks: [{ args: ['hook', kind], command: bin, type: 'command' }] },
      ];
    }

    mergeOwnedHooks(settingsPath, ourHooks);
    return `merged into ${settingsPath}`;
  } catch (err) {
    process.stderr.write(`Error wiring Claude Code: ${(err as Error).message}\n`);
    return null;
  }
}

function removeClaudeCode(): RemoveOutcome {
  const settingsPath = CLAUDE_SETTINGS_PATH();
  try {
    return removeOwnedHooks(settingsPath) ? 'removed' : 'unchanged';
  } catch (err) {
    process.stderr.write(`Error removing Claude Code hooks: ${(err as Error).message}\n`);
    return 'failed';
  }
}

const base = createStdinHookAdapter({
  agentType: 'CLAUDE_CODE',
  buildTool: (raw, _aliases, kind) => buildClaudeToolInfo(raw, kind),
  enrich: (event, _kind, raw) => {
    enrichClaudeMetadata(event.metadata, event.event_type, raw);
  },
  eventMap: HOOK_KIND_TO_EVENT_TYPE,
  install: {
    agentName: 'Claude Code',
    apply: applyClaudeCode,
    detect: detectClaudeCode,
    remove: removeClaudeCode,
    renderSnippet,
    settingsHint: 'Add to ~/.claude/settings.json:',
  },
  knownKeys: CLAUDE_KNOWN_KEYS,
  // Claude Code ships the transcript at Stop, and again at SessionEnd — the one
  // hook that fires however the session ends (/exit, ctrl-D, /clear, logout),
  // where Stop never fires if the user quits mid-response. The path + session id
  // come from the hook payload (transcript_path / session_id), not a computed
  // location.
  transcriptKinds: ['stop', 'session-end'],
});

/**
 * A SessionEnd or SubagentStop payload dressed as the Stop whose turns it mints.
 * Everything is kept except SessionEnd's own `reason`, SubagentStop's own agent fields
 * (`mintTurn` names the agent), and `stop_hook_active` (a Stop-only flag) defaults
 * to false so the metadata keys line up. `admitsToMetadata` still decides what reaches
 * metadata, as for a real Stop.
 *
 * What is NOT the same as a turn a Stop mints: Claude Code builds a SessionEnd payload
 * without the permission mode and effort a Stop carries, so `session_context.mode` of
 * these turns is the default rather than e.g. `accept_edits`, `metadata.effort` is
 * absent, and `stop_hook_active` is the default. Ingest keeps whichever row for an
 * (event_id, ts) arrives first, so a turn's mode follows the hook that reached it first.
 */
function stopShaped(raw: Record<string, unknown>): Record<string, unknown> {
  const {
    agent_id: _agentId,
    agent_transcript_path: _agentTranscriptPath,
    reason: _reason,
    ...rest
  } = raw;
  return { stop_hook_active: false, ...rest, hook_event_name: 'Stop' };
}

/** Bytes of transcript read per window at SessionEnd (a cold one can be 100 MB). */
const TAIL_WINDOW_BYTES = 4 * 1024 * 1024;

type TailOpts = { chunkSize: number; shouldStop(): boolean };

/**
 * The uuids of the main transcript's assistant lines that no hook has read yet, or null when
 * the time ran out first.
 *
 * A forked or compacting subagent's file starts with a copy of the parent's lines, uuids
 * included, and an event id is made from the uuid. Those turns are the parent's. For a turn the
 * parent's cursor is past that is harmless (its event was queued first, and the copy is dropped
 * as a repeat), but SubagentStop runs before the Stop that reads the current turn: there the
 * copy would come first, with `agent_id` and no `turn_number`, and the real one be the repeat.
 * This costs what the parent gained since its last Stop, once per subagent.
 */
function unreadUuids(sessionId: string, path: string, opts: TailOpts): Set<string> | null {
  const uuids = new Set<string>();
  let { offset } = readCursor(sessionId, path).cursor;
  try {
    for (;;) {
      if (opts.shouldStop()) {
        return null;
      }
      const window = readLinesWindow(path, offset, TAIL_WINDOW_BYTES);
      if (window.newOffset === offset) {
        return uuids;
      }
      for (const { text } of window.lines) {
        const entry = safeJsonLine(text);
        if (isAssistantEntry(entry) && entry.uuid) {
          uuids.add(entry.uuid);
        }
      }
      offset = window.newOffset;
    }
  } catch (err) {
    // An unreadable parent is no reason to lose the subagent's usage.
    log('warn', 'claude.usage.read_failed', { message: (err as Error).message });
    return uuids;
  }
}

/**
 * The turns of one transcript past its cursor, in chunks (see `HookAdapter.tail`):
 * the session's own, or a subagent's (`agentId` set), which has a cursor of its own.
 *
 * Same cursor, same deterministic ids and same Stop-typed events as `stopWithUsage`,
 * so Stop-then-SessionEnd reads each turn once. Unlike Stop it is chunked and
 * time-boxed: each chunk's `commit` moves the cursor to the byte just past the last
 * line that chunk covered, with the turn ordinal at that point, so a kill, a full
 * queue or the deadline leave a cursor that is exact and the rest is read by the
 * next Stop, SessionEnd or import. A chunk ends where a NEW message begins, so the
 * lines of one message land in one chunk. An empty transcript tail commits nothing.
 *
 * `parentPath` is the main transcript, for a subagent read BEFORE it (see unreadUuids).
 */
function* transcriptTail(
  template: ConformantEvent,
  transcriptPath: string,
  agentId: string | null,
  opts: TailOpts,
  parentPath: string | null = null,
): Generator<TailChunk, void, void> {
  const key = agentId === null ? template.session_id : `${template.session_id}.${agentId}`;
  const { cursor, existed } = readCursor(key, transcriptPath);
  if (!existed) {
    pruneStaleCursors(cursorDir());
  }
  // Copied lines are the start of the file, so a read that resumes has them behind it.
  const parentUuids =
    parentPath !== null && cursor.offset === 0
      ? unreadUuids(template.session_id, parentPath, opts)
      : new Set<string>();
  if (parentUuids === null) {
    return; // SessionEnd reads this file, after the parent's
  }
  const grouper = new TurnGrouper(cursor.turns, cursor.messageIds);
  const rejections = new RejectionReader(cursor.openCalls);
  let rejected: ConformantEvent[] = [];
  let pending: NewTurn[] = [];
  let offset = cursor.offset; // where the next window starts
  let covered = offset; // the byte just past the last line looked at
  let doneAt = offset; // the byte just past the last chunk handed out

  /** Everything pending, with a cursor at `covered` and the ordinal `turns`. */
  const chunk = (turns: number): TailChunk => {
    const next: TurnCursor = {
      messageIds: grouper.messageIdsThrough(turns),
      offset: covered,
      openCalls: rejections.open,
      path: transcriptPath,
      turns,
    };
    const events = [
      ...rejected,
      ...pending.map((t) => mintTurn(template, t.turn, t.turnNumber, agentId)),
    ];
    rejected = [];
    pending = [];
    doneAt = covered;
    return { commit: () => writeCursor(key, next), events };
  };
  /** The time box ended the pass: say how much is left, so a silent cut-off is not invisible. */
  const stoppedAtDeadline = (turns: number) => {
    let remaining = -1;
    try {
      remaining = statSync(transcriptPath).size - doneAt;
    } catch {
      // the log line is best effort
    }
    log('info', 'hook.tail.deadline', {
      queued: turns - cursor.turns,
      remaining_bytes: remaining,
    });
  };

  let atEnd = false;
  while (!atEnd && !opts.shouldStop()) {
    let window: ReturnType<typeof readLinesWindow>;
    try {
      window = readLinesWindow(transcriptPath, offset, TAIL_WINDOW_BYTES);
    } catch (err) {
      // A missing or unreadable transcript costs the usage, never the hook.
      log('warn', 'claude.usage.read_failed', { message: (err as Error).message });
      return;
    }
    for (const { text, end } of window.lines) {
      const entry = safeJsonLine(text);
      if (isAssistantEntry(entry) && !parentUuids.has(entry.uuid ?? '')) {
        const added = grouper.add(entry);
        if (isNewTurn(added)) {
          if (pending.length >= opts.chunkSize) {
            const before = added.turnNumber - 1;
            yield chunk(before);
            if (opts.shouldStop()) {
              stoppedAtDeadline(before);
              return;
            }
          }
          pending.push(added);
        }
      }
      if (isTranscriptEntry(entry) && !parentUuids.has(entry.uuid ?? '')) {
        for (const call of rejections.add(entry)) {
          rejected.push(mintRejection(template, call, agentId));
        }
      }
      covered = end;
    }
    atEnd = window.newOffset === offset;
    offset = window.newOffset;
    covered = offset;
  }
  if (covered > doneAt) {
    yield chunk(grouper.count);
  }
  if (!atEnd) {
    stoppedAtDeadline(grouper.count);
  }
}

/**
 * The bulk usage reads: what the main transcript gained after the last Stop, at
 * SessionEnd, and the subagents' transcripts, each at its SubagentStop.
 *
 * Claude Code writes a subagent's turns to a file of its own (lib/claude-projects.ts),
 * never into the parent's, so the main reads cannot see them. SessionEnd also looks
 * at every subagent file of the session, for agents whose SubagentStop never ran
 * (killed, or wired after they finished); those already read are at their cursor.
 * Usage only: no subagent transcript is uploaded.
 */
function* usageTail(
  kind: string,
  raw: Record<string, unknown>,
  opts: TailOpts,
): Generator<TailChunk, void, void> {
  if (kind !== 'session-end' && kind !== 'subagent-stop') {
    return;
  }
  let template: ConformantEvent;
  try {
    template = base.mapPayload('stop', stopShaped(raw));
  } catch {
    return;
  }
  if (template.session_id === NIL_UUID) {
    return;
  }
  if (kind === 'subagent-stop') {
    const path = raw.agent_transcript_path;
    const agentId = typeof path === 'string' ? subagentIdFromPath(path) : null;
    if (typeof path === 'string' && agentId !== null) {
      const parent = raw.transcript_path;
      const parentPath = typeof parent === 'string' && parent.length > 0 ? parent : null;
      yield* transcriptTail(template, path, agentId, opts, parentPath);
    }
    return;
  }
  const transcriptPath = raw.transcript_path;
  if (typeof transcriptPath !== 'string' || transcriptPath.length === 0) {
    return;
  }
  yield* transcriptTail(template, transcriptPath, null, opts);
  for (const path of listSubagentFiles(transcriptPath)) {
    if (opts.shouldStop()) {
      return;
    }
    yield* transcriptTail(template, path, subagentIdFromPath(path), opts);
  }
}

export const claudeCodeAdapter: HookAdapter = {
  ...base,

  mapBatch(kind: string, raw: Record<string, unknown>): ConformantEvent[] | null {
    // Only `stop`. A SubagentStop is one event of its own; the subagent's usage is
    // in another file and is read after that event is queued: see `tail`.
    return kind === 'stop' ? stopWithUsage(raw) : null;
  },

  // Bulk work done AFTER the hook's own event is queued (see `HookAdapter.tail`).
  tail: usageTail,
};

/**
 * Claude Code's hook payload → canonical Event. Thin wrapper over the adapter,
 * kept because the queue and the mapping tests address it by name.
 *
 * Single-event mapping only — it does NOT go through `mapBatch`, so it never
 * carries per-turn usage. `hook-entry` is the caller that sees the batch.
 */
export function toEvent(kind: HookKind, raw: ClaudeCodeHookPayload): Event {
  return claudeCodeAdapter.mapPayload(kind, raw) as Event;
}
