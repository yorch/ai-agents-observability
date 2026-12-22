import {
  chmodSync,
  type Dirent,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

import {
  classifyNotification,
  type Event,
  type EventType,
  type ToolInfo,
  toolCategory,
} from '@ai-agents-observability/schemas';

import { clientInfo } from '../lib/client-info';
import { addNotify, NOTIFY_WRAPPER_NAME, type NotifyEdit, removeNotify } from '../lib/codex-notify';
import {
  type CodexToolCall,
  type CodexUsage,
  codexExitStatus,
  parseRolloutRecords,
  usageDelta,
} from '../lib/codex-rollout';
import {
  BACKUP_SUFFIX,
  createBackupIfAbsent,
  dirExists,
  type HookEntries,
  homeDir,
  isRenderedFor,
  mergeOwnedHooks,
  ownedHooksState,
  readJsonFile,
  removeBackup,
  removeOwnedHooks,
  shellQuote,
  type WiringState,
  writeFileAtomic,
} from '../lib/config-wire';
import { deferCommit } from '../lib/deferred-commit';
import { isPlainRecord, pickString } from '../lib/fields';
import { userIdClaim } from '../lib/identity';
import { log } from '../lib/log';
import { agentStateDir } from '../lib/paths';
import { NIL_UUID, sessionUuid } from '../lib/session-id';
import { pruneStaleCursors } from '../lib/state-sweep';
import { readNewLines, safeJsonLine } from '../lib/tail-read';
import { uuidv7 } from '../lib/uuid';
import type {
  AdapterInstallConfig,
  ConformantEvent,
  HookAdapter,
  RemoveOutcome,
  TranscriptTarget,
} from './index';
import { buildGenericToolInfo, createStdinHookAdapter } from './stdin-hook-factory';

// OpenAI Codex CLI adapter — TWO capture paths, because Codex has two extension
// points and the good one is still experimental.
//
// 1. NATIVE LIFECYCLE HOOKS (preferred, P12-004). Codex now ships Claude-shaped
//    stdin hooks — SessionStart, PreToolUse, PostToolUse, UserPromptSubmit, Stop,
//    SubagentStop, PreCompact, PermissionRequest, SessionEnd — carrying
//    `session_id`, `transcript_path`, `cwd`, `hook_event_name`, `model`, `turn_id`,
//    and the usual `tool_name` / `tool_input` / `tool_response`. That is the
//    stdin-hook factory's shape exactly, so per-tool capture is configuration.
//    Newer Codex versions run them by default, but SKIP every hook the user has not
//    reviewed and trusted in `/hooks`; older ones need `[features] hooks = true`. So
//    install uses them only when that flag is written out in config.toml, and
//    otherwise wires `notify`, which works at once on every version.
//
// 2. `notify` (fallback, P8-007). Codex's long-stable extension point: one
//    invocation per turn, with no per-tool or token data. The rich record lives in
//    the per-session rollout JSONL under `~/.codex/sessions`, so one `notify` call
//    legitimately expands into MANY events — the turn's tool calls plus a
//    usage-bearing Stop — via the seam's `mapBatch`, behind a per-session byte
//    cursor so prior turns are never re-emitted.
//
// The rollout read survives the upgrade for ONE reason: the hook payload carries
// `model` but no token usage. So on the hooks path the rollout is read only for
// usage on Stop, not to infer tool calls.
//
// Lifecycle mapping (codex kind → canonical EventType):
//   session-start       → SessionStart      (hook + notify)
//   user-prompt-submit  → UserPromptSubmit  (hook; notify reads it from the rollout)
//   pre-tool-use        → PreToolUse        (hook only)
//   post-tool-use       → PostToolUse       (hook only)
//   permission-request  → Notification      (hook only)
//   pre-compact         → PreCompact        (hook only)
//   subagent-stop       → SubagentStop      (hook only)
//   stop                → Stop              (hook)
//   turn-complete       → Stop              (notify: agent-turn-complete)
//   session-end         → SessionEnd        (hook + notify)
// Codex's PostCompact and SubagentStart have no canonical equivalent and are not
// registered — we never synthesize a non-schema event_type.

const CODEX_EVENT_TYPE: Record<string, EventType> = {
  'permission-request': 'Notification',
  'post-tool-use': 'PostToolUse',
  'pre-compact': 'PreCompact',
  'pre-tool-use': 'PreToolUse',
  'session-end': 'SessionEnd',
  'session-start': 'SessionStart',
  stop: 'Stop',
  'subagent-stop': 'SubagentStop',
  'turn-complete': 'Stop',
  'user-prompt-submit': 'UserPromptSubmit',
};

/** The kind Codex's `notify` program feeds us — the only non-hook entry point. */
const NOTIFY_KIND = 'turn-complete';

// Payload keys captured structurally by the hook path. `model` and `turn_id` are
// deliberately absent so they flow into metadata: `turn_id` is the only
// turn-scoped correlator Codex gives us, and `model` is worth keeping even on
// events with no usage to price.
const CODEX_KNOWN_KEYS = [
  'cwd',
  'hook_event_name',
  'permission_mode',
  'prompt',
  'session_id',
  'tool_input',
  'tool_name',
  'tool_response',
  'transcript_path',
];

const ROLLOUT_RE = /^rollout-.*\.jsonl$/;
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

// ── Event assembly ────────────────────────────────────────────────────────────

function assemble(
  eventType: EventType,
  sessionId: string,
  cwd: string,
  extra?: Partial<Event>,
): ConformantEvent {
  return {
    agent_type: 'CODEX',
    client: clientInfo(),
    event_id: uuidv7(),
    event_type: eventType,
    metadata: {},
    redaction_flags: [],
    schema_version: 1,
    session_context: { cwd, git: null, is_resume: false, mode: 'normal' },
    session_id: sessionId,
    ts: new Date().toISOString(),
    user_id_claim: userIdClaim(),
    ...extra,
  } as ConformantEvent;
}

function toolInfo(call: CodexToolCall): ToolInfo {
  const isMcp = call.name.startsWith('mcp__');
  return {
    // codex's rollout file records only byte counts for a tool call, not its
    // arguments, so no target or command is derivable here (P13-003). Null is
    // the honest answer: the trajectory scorers exclude unobservable calls
    // rather than bucketing them together and inventing repeats.
    action: null,
    category: toolCategory('CODEX', call.name, isMcp),
    // Same honesty as `action` above (P14-010): `parseRolloutRecords` tracks no
    // per-call timestamp for a function_call/function_call_output pair, so
    // duration is genuinely unobservable on this path, not merely unread.
    duration_ms: null,
    exit_status: call.exitStatus,
    input_bytes: call.inputBytes,
    input_hash: null,
    mcp_server: null,
    mcp_tool: null,
    name: call.name,
    output_bytes: call.outputBytes,
    skill: null,
    slash_command: null,
    subagent_type: null,
    target_hash: null,
    // No per-call join key adopted for this agent — see the note in
    // `stdin-hook-factory.ts`'s buildGenericToolInfo (P14-006).
    tool_use_id: null,
    was_denied: call.wasDenied,
    was_interrupted: false,
  };
}

// OpenAI's `input_tokens` is the *total* prompt size: the cached-read and
// cache-write tokens are subsets of it, not counters beside it (Anthropic's are
// beside it, which is the convention `computeCostUsd` assumes — it bills all four
// counts at their own rate and sums). Passing OpenAI's number through unchanged
// therefore bills the cached tokens twice, at full input rate on top of their
// discounted rate. Subtract here, where the provider's semantics are known;
// ingest stays agent-neutral. Clamped at 0: the counters come from a JSONL we do
// not control, and a negative token count would be worse than a lossy one.
function llmBlock(usage: CodexUsage): NonNullable<Event['llm']> {
  const cached = usage.cacheReadTokens + usage.cacheWriteTokens;
  return {
    cache_creation_tokens: usage.cacheWriteTokens,
    cache_read_tokens: usage.cacheReadTokens,
    cost_usd: 0, // computed ingest-side from the codex price table
    input_tokens: Math.max(0, usage.inputTokens - cached),
    model: usage.model ?? 'unknown',
    output_tokens: usage.outputTokens,
  };
}

function hasUsage(usage: CodexUsage | null): usage is CodexUsage {
  return (
    usage !== null && (usage.model !== null || usage.inputTokens > 0 || usage.outputTokens > 0)
  );
}

// ── Rollout location ──────────────────────────────────────────────────────────

function codexHome(): string {
  return process.env.CODEX_HOME ?? join(homeDir(), '.codex');
}

function codexSessionsDir(): string {
  return join(codexHome(), 'sessions');
}

// ── Which capture path is live ────────────────────────────────────────────────

// Is OUR BINARY wired as a Codex lifecycle hook?
//
// This deliberately asks a narrower question than "are Codex hooks enabled". The
// notify path stands down when this is true, so a false positive is a total
// telemetry blackout — and "some hooks config exists" is a false positive: a user
// can have their own `hooks.json` for an unrelated lint hook, or `hooks = true`
// under a different table, while telemetry is still wired through `notify` alone.
// So the test is for a hook command that names this tool.
//
// Memoized per process (each hook invocation is a fresh process). Never throws:
// an unreadable config reads as "not wired", which keeps the fallback path alive
// rather than losing the turn.
let hooksWiredMemo: boolean | null = null;

// Matches OUR HOOK INVOCATION specifically (`--agent codex`) and nothing else.
//
// A bare `aiot` substring test would have been catastrophic here: the
// notify install snippet this very file generates writes
// `notify = ["~/.codex/aiot-notify.sh"]` INTO config.toml. A
// notify-only install would then self-detect as hooks-wired, stand the notify
// path down, and capture nothing at all — the exact blackout the narrow test
// exists to prevent, on the default install.
const OUR_HOOK_MARKER = /--agent["'\s,]+codex/;

export function codexHooksWired(): boolean {
  if (hooksWiredMemo !== null) {
    return hooksWiredMemo;
  }
  hooksWiredMemo = detectHooksWired();
  return hooksWiredMemo;
}

/** Test seam: forget the memoized answer. */
export function resetCodexHooksCache(): void {
  hooksWiredMemo = null;
}

function detectHooksWired(): boolean {
  try {
    if (hooksJsonRunsUs(readJsonFile(CODEX_HOOKS_JSON()))) {
      return true;
    }
  } catch {
    // unreadable — try config.toml
  }
  try {
    // Comments don't wire anything: our own notify instructions are pasted into
    // config.toml as `#` comments, and they legitimately contain the hook
    // invocation as documentation.
    const active = readFileSync(CODEX_CONFIG_TOML(), 'utf8').split('\n').map(stripComment);
    return OUR_HOOK_MARKER.test(active.join('\n'));
  } catch {
    return false;
  }
}

/**
 * Does hooks.json hold our invocation in the shape Codex RUNS: a matcher group's
 * `hooks[]` handler whose `command` is a string? Earlier versions of this adapter
 * wrote `{command: [argv]}` straight into the event's array. Codex reads that as a
 * group with no handlers and never runs it, so counting it as wired made `notify`
 * stand down for a hook that captures nothing.
 */
function hooksJsonRunsUs(config: unknown): boolean {
  const hooks = isPlainRecord(config) ? config.hooks : null;
  return (
    isPlainRecord(hooks) &&
    Object.values(hooks)
      .flatMap((groups) => (Array.isArray(groups) ? groups : []))
      .flatMap((group) => (isPlainRecord(group) && Array.isArray(group.hooks) ? group.hooks : []))
      .some(
        (h) => isPlainRecord(h) && typeof h.command === 'string' && OUR_HOOK_MARKER.test(h.command),
      )
  );
}

/**
 * Did the user turn Codex's hook SYSTEM on explicitly (`[features] hooks = true`)?
 * Used only to pick the install path, never to suppress capture.
 *
 * A MISSING flag deliberately answers false, although current Codex versions enable
 * hooks by default: they also skip untrusted hooks, so picking the hooks path for a
 * user who did not ask for it would capture nothing until they open `/hooks`.
 *
 * TOML-aware enough to avoid the obvious traps: trailing comments, the
 * `[features]` table specifically (a `hooks = true` under `[tui]` is a different
 * setting), the `features = { hooks = true }` inline table, and the deprecated
 * `codex_hooks` alias.
 */
export function codexHooksFeatureEnabled(): boolean {
  let config: string;
  try {
    config = readFileSync(join(codexHome(), 'config.toml'), 'utf8');
  } catch {
    return false;
  }
  let section = '';
  for (const rawLine of config.split('\n')) {
    const line = stripComment(rawLine).trim();
    if (line.length === 0) {
      continue;
    }
    const table = /^\[([^\]]+)\]$/.exec(line);
    if (table?.[1]) {
      section = table[1].trim();
      continue;
    }
    if (/^features\s*=\s*\{.*\bhooks\s*=\s*true\b.*\}$/.test(line)) {
      return true;
    }
    if (section === 'features' && /^(codex_)?hooks\s*=\s*"?true"?$/.test(line)) {
      return true;
    }
  }
  return false;
}

/** Drop a trailing `#` comment that is not inside a quoted string. */
function stripComment(line: string): string {
  let inQuote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (ch === inQuote) {
        inQuote = null;
      }
    } else if (ch === '"' || ch === "'") {
      inQuote = ch;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

// Recursively collect rollout files (newer Codex nests them under YYYY/MM/DD/),
// newest first. Bounded depth; never throws. Each file is stat'd exactly once —
// the recursive call carries mtime up rather than the parent re-statting.
function collectRollouts(dir: string, depth = 0): { path: string; mtime: number }[] {
  if (depth > 5 || !existsSync(dir)) {
    return [];
  }
  const out: { path: string; mtime: number }[] = [];
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  for (const entry of entries) {
    // Symlinks are skipped for the same reason the other walkers skip them: a
    // link in the agent's storage must not send the scan into an arbitrary tree.
    if (entry.isSymbolicLink()) {
      continue;
    }
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectRollouts(full, depth + 1));
    } else if (ROLLOUT_RE.test(entry.name)) {
      try {
        out.push({ mtime: statSync(full).mtimeMs, path: full });
      } catch {
        // vanished between readdir and stat
      }
    }
  }
  return out;
}

function listRollouts(dir: string): string[] {
  return collectRollouts(dir)
    .sort((a, b) => b.mtime - a.mtime)
    .map((x) => x.path);
}

function sessionIdFromPath(path: string): string | null {
  return path.match(UUID_RE)?.[0] ?? null;
}

// Session/conversation id and working dir, read from a Codex notify payload under
// any of the field spellings Codex has used. Shared by mapPayload (fallback Stop)
// and locateRollout so the two never drift on which keys they accept.
const SESSION_ID_KEYS = [
  'session-id',
  'session_id',
  'sessionId',
  'conversation-id',
  'conversation_id',
  'thread-id',
  'thread_id',
  'turn-id',
  'turn_id',
];

function sessionIdFromPayload(raw: Record<string, unknown>): string | null {
  return pickString(raw, SESSION_ID_KEYS);
}

function cwdFromPayload(raw: Record<string, unknown>): string {
  return str(raw.cwd ?? raw['working-directory'] ?? raw.directory, process.cwd());
}

type RolloutLocation = { path: string; sessionId: string; cwd: string };

// One hook invocation (one process) calls locateRollout twice — mapBatch and
// transcriptTarget both need it — and each call is a full recursive directory
// walk + stat of ~/.codex/sessions. Memoize on the payload object so the walk
// runs once per invocation. (The cache is keyed by reference and the process is
// short-lived, so it never grows.)
const locationMemo = new WeakMap<object, RolloutLocation | null>();

function locateRollout(raw: Record<string, unknown>): RolloutLocation | null {
  if (locationMemo.has(raw)) {
    return locationMemo.get(raw) ?? null;
  }
  const result = locateRolloutUncached(raw);
  locationMemo.set(raw, result);
  return result;
}

// Find the rollout file for this notify event: an explicit path on the payload if
// Codex provides one, else the file whose name contains the payload's session id,
// else the most recently modified rollout. Returns null when none is found.
function locateRolloutUncached(raw: Record<string, unknown>): RolloutLocation | null {
  const cwd = cwdFromPayload(raw);

  const explicit = pickString(raw, [
    'rollout-path',
    'rollout_path',
    'session-file',
    'session_file',
    'path',
  ]);
  if (explicit && existsSync(explicit)) {
    return { cwd, path: explicit, sessionId: sessionUuid('CODEX', sessionIdFromPath(explicit)) };
  }

  const files = listRollouts(codexSessionsDir());
  const newest = files[0];
  if (newest === undefined) {
    return null;
  }

  const id = sessionIdFromPayload(raw);
  const path = (id ? files.find((f) => f.includes(id)) : undefined) ?? newest;
  // The rollout filename carries a UUID (pass-through); the payload fallback may
  // not, so both go through normalization (P12-002).
  return { cwd, path, sessionId: sessionUuid('CODEX', sessionIdFromPath(path) ?? id) };
}

// ── Cursor (per-session byte offset + last cumulative usage) ────────────────────

// `path` is part of the cursor because an offset is only meaningful against the
// file it was measured in. Both capture paths write this cursor under the same
// session key but can resolve different files (the hooks path trusts the
// payload's transcript_path; notify scans for the rollout), and a stale offset
// carried across files either skips a turn's records or re-reads them.
//
// It is NOT dropped when the session ends: a session can be resumed, usage is a running
// total, and live event ids are random, so a lost baseline bills the whole history
// again. For the same reason it is kept far longer than Claude Code's cursors, whose
// re-reads dedupe.
type Cursor = { offset: number; path: string | null; usage: CodexUsage | null };
const CURSOR_TTL_DAYS = 180;

function codexCursorDir(): string {
  return agentStateDir('codex');
}

function cursorPath(sessionId: string): string {
  return join(codexCursorDir(), `${sessionId}.json`);
}

function readCursor(sessionId: string, forPath: string): Cursor {
  try {
    // Small JSON file — one read beats open + stat + readSync + close.
    const parsed = JSON.parse(readFileSync(cursorPath(sessionId), 'utf8'));
    if (parsed && typeof parsed.offset === 'number') {
      // A cursor from a different file cannot be trusted for its offset; keep the
      // usage baseline (cumulative totals carry across a rollout rotation) but
      // start reading from the beginning of the new file.
      const samePath = typeof parsed.path === 'string' && parsed.path === forPath;
      return {
        offset: samePath ? parsed.offset : 0,
        path: forPath,
        usage: parsed.usage ?? null,
      };
    }
  } catch {
    // no cursor yet
  }
  pruneStaleCursors(codexCursorDir(), CURSOR_TTL_DAYS);
  return { offset: 0, path: forPath, usage: null };
}

function writeCursor(sessionId: string, cursor: Cursor): void {
  const p = cursorPath(sessionId);
  // 0o700 like every other per-session state dir under the telemetry home: this
  // holds session ids and token counts.
  mkdirSync(dirname(p), { mode: 0o700, recursive: true });
  writeFileSync(p, JSON.stringify(cursor), { encoding: 'utf8', mode: 0o600 });
}

// ── Adapter ─────────────────────────────────────────────────────────────────

// The native-hooks path. Codex's payload is Claude-shaped, so this is pure
// configuration — no Codex-specific mapping code beyond the event names and reading
// an exit status out of the tool output.
const hookAdapter = createStdinHookAdapter({
  agentType: 'CODEX',
  buildTool: (raw, aliases, kind) => {
    const tool = buildGenericToolInfo(raw, aliases, kind, 'CODEX');
    if (kind === 'post-tool-use') {
      tool.exit_status = codexExitStatus(raw.tool_response);
    }
    return tool;
  },
  enrich: (event, _kind, raw) => {
    // PermissionRequest lands as a Notification; classify it the same way Claude's
    // permission prompts are, so `notification_kind` aggregates across agents.
    if (event.event_type === 'Notification') {
      event.metadata.notification_kind = classifyNotification('permission_request', raw.message);
    }
  },
  eventMap: CODEX_EVENT_TYPE,
  install: {
    agentName: 'Codex CLI',
    renderSnippet: (bin) => renderSnippet(bin),
    settingsHint: '',
  },
  knownKeys: CODEX_KNOWN_KEYS,
  // Codex hands us the transcript path directly on every hook — no directory scan.
  transcriptKinds: ['stop', 'session-end'],
});

// `notify`'s turn-complete has no native hook event, so the hook sub-adapter's
// installed set is the hook kinds only; the exported adapter widens isHookKind
// back to every kind it accepts (below).

function mapPayload(kind: string, raw: Record<string, unknown>): ConformantEvent {
  if (kind !== NOTIFY_KIND) {
    return hookAdapter.mapPayload(kind, raw);
  }
  // `notify` payloads spell the session id half a dozen ways and carry no
  // hook_event_name, so they get the hand-rolled reader rather than the factory.
  const eventType = CODEX_EVENT_TYPE[kind] ?? 'Notification';
  const sessionId = sessionUuid('CODEX', sessionIdFromPayload(raw));
  return assemble(eventType, sessionId, cwdFromPayload(raw));
}

/**
 * Rollout usage consumed since the last read. Returns a `commit()` the caller
 * hands to `deferCommit`, which runs it only once the events are durably queued —
 * advancing the cursor any earlier would consume a turn's records and then lose
 * them if anything downstream failed, because the next turn diffs against the
 * already-advanced baseline.
 */
function readUsageDelta(loc: RolloutLocation): {
  commit: () => void;
  delta: CodexUsage | null;
  toolCalls: ReturnType<typeof parseRolloutRecords>['toolCalls'];
  userMessageTimes: ReturnType<typeof parseRolloutRecords>['userMessageTimes'];
} {
  const cursor = readCursor(loc.sessionId, loc.path);
  const { lines, newOffset } = readNewLines(loc.path, cursor.offset);
  const records = lines.map(safeJsonLine).filter((r): r is Record<string, unknown> => r !== null);
  const { cumulativeUsage, toolCalls, userMessageTimes } = parseRolloutRecords(records);
  // `token_count` in the rollout is a running total, so it is diffed to a per-turn
  // delta — never summed.
  const delta = usageDelta(cursor.usage, cumulativeUsage);
  // The model only appears on a turn_context/session_meta record, which shows up
  // once near the top of the file. Carrying it forward in the cursor is what keeps
  // turn 3 onward from reporting `model: unknown` (and therefore $0 cost).
  const carried: CodexUsage | null = cumulativeUsage
    ? { ...cumulativeUsage, model: cumulativeUsage.model ?? cursor.usage?.model ?? null }
    : cursor.usage;
  return {
    commit: () => {
      // A nil session id means "unknown session" — several of them would share one
      // cursor file and apply each other's offsets. Skip the write entirely.
      if (loc.sessionId === NIL_UUID) {
        return;
      }
      writeCursor(loc.sessionId, { offset: newOffset, path: loc.path, usage: carried });
    },
    delta: delta ? { ...delta, model: delta.model ?? cursor.usage?.model ?? null } : delta,
    toolCalls,
    userMessageTimes,
  };
}

// Multi-event path. Two shapes, one per capture path:
//
//   stop (hook)      → exactly one Stop, with usage read from the rollout. Tool
//                      calls already arrived as their own PreToolUse/PostToolUse
//                      hooks, so expanding them here would double-count.
//   turn-complete    → the P8-007 expansion: a UserPromptSubmit per message the user
//   (notify)           sent, a PostToolUse per tool call in the turn and a
//                      usage-bearing Stop, all inferred from the rollout,
//                      because `notify` carries none of it.
//
// Any failure returns null so the transport falls back to the single-event
// mapPayload (a bare Stop) — a broken rollout never blocks the turn signal.
function mapBatch(kind: string, raw: Record<string, unknown>): ConformantEvent[] | null {
  if (kind === 'stop') {
    return stopWithUsage(raw);
  }
  if (kind !== NOTIFY_KIND) {
    return null;
  }
  // Both paths wired at once would emit two Stops per turn and count every tool
  // call twice. The hooks path is strictly richer, so notify stands down — but
  // ONLY when our binary is actually registered as a Codex hook, because standing
  // down wrongly means this session reports nothing at all.
  if (codexHooksWired()) {
    log('info', 'codex.notify.stood_down', { reason: 'hooks_wired' });
    return [];
  }
  try {
    const loc = locateRollout(raw);
    if (!loc) {
      return null;
    }
    const { commit, delta, toolCalls, userMessageTimes } = readUsageDelta(loc);

    const events: ConformantEvent[] = [
      // At the time it was sent: how long the person took is read from the previous Stop to here.
      ...userMessageTimes.map((ts) =>
        assemble('UserPromptSubmit', loc.sessionId, loc.cwd, ts ? { ts } : undefined),
      ),
      ...toolCalls.map((c) =>
        assemble('PostToolUse', loc.sessionId, loc.cwd, { tool: toolInfo(c) }),
      ),
    ];
    events.push(
      assemble(
        'Stop',
        loc.sessionId,
        loc.cwd,
        hasUsage(delta) ? { llm: llmBlock(delta) } : undefined,
      ),
    );
    // Deferred: `hook-entry` runs it after the events are queued. Calling it
    // here advanced the rollout cursor past turns an enqueue failure would then
    // drop. See lib/deferred-commit.ts.
    deferCommit('codex.cursor', commit);
    return events;
  } catch {
    return null;
  }
}

// The hooks path's one piece of real logic: Codex's Stop hook carries `model` but
// no token usage, so the usage is read from the rollout and attached to the event
// the factory built. Returning null falls back to a usage-less Stop.
function stopWithUsage(raw: Record<string, unknown>): ConformantEvent[] | null {
  try {
    const event = hookAdapter.mapPayload('stop', raw);
    const loc = rolloutForHook(raw, event.session_id);
    if (!loc) {
      // No rollout for this session — still emit the Stop, carrying the model the
      // hook payload gave us so the turn is at least attributable to a model.
      return [withModelOnly(event, raw)];
    }
    const { commit, delta } = readUsageDelta(loc);
    if (!hasUsage(delta)) {
      deferCommit('codex.cursor', commit);
      return [withModelOnly(event, raw)];
    }
    const model = str(raw.model, delta.model ?? 'unknown');
    const withUsage = { ...event, llm: { ...llmBlock(delta), model } } as ConformantEvent;
    // Deferred: `hook-entry` runs it after the events are queued. Calling it
    // here advanced the rollout cursor past turns an enqueue failure would then
    // drop. See lib/deferred-commit.ts.
    deferCommit('codex.cursor', commit);
    return [withUsage];
  } catch {
    return null;
  }
}

/** A Stop with no usage still carries `model` when the hook payload had one —
 * model attribution is useful even at zero tokens, and losing it is why so many
 * Codex Stops ended up unpriceable. */
function withModelOnly(event: ConformantEvent, raw: Record<string, unknown>): ConformantEvent {
  const model = typeof raw.model === 'string' && raw.model.length > 0 ? raw.model : null;
  if (!model) {
    return event;
  }
  return {
    ...event,
    llm: {
      cache_creation_tokens: 0,
      cache_read_tokens: 0,
      cost_usd: 0,
      input_tokens: 0,
      model,
      output_tokens: 0,
    },
  } as ConformantEvent;
}

/**
 * Where a hook event's rollout lives: `transcript_path`, which Codex sends on
 * every hook. There is deliberately NO directory-scan fallback here — the scan
 * returns the newest rollout of ANY session, so with two Codex sessions running it
 * would bill one session's tokens to the other, poison the other's cursor, and key
 * the transcript to the wrong session. Returning null (no usage) beats guessing.
 */
function rolloutForHook(
  raw: Record<string, unknown>,
  normalizedSessionId: string,
): RolloutLocation | null {
  const transcriptPath = raw.transcript_path;
  if (
    typeof transcriptPath === 'string' &&
    transcriptPath.length > 0 &&
    existsSync(transcriptPath)
  ) {
    return {
      cwd: str(raw.cwd, process.cwd()),
      path: transcriptPath,
      sessionId: normalizedSessionId,
    };
  }
  return null;
}

/** The script `notify` runs. Codex passes the notification JSON as the first argument. */
function notifyWrapper(bin: string): string {
  return `#!/bin/sh\nprintf '%s' "$1" | ${shellQuote(bin)} hook ${NOTIFY_KIND} --agent codex\n`;
}

function renderSnippet(bin: string): string {
  return [
    `# 1. Save this wrapper as ${CODEX_NOTIFY_WRAPPER()} and \`chmod +x\` it.`,
    '#    Codex passes the notification JSON as the first argument:',
    notifyWrapper(bin),
    `# 2. Point Codex at the wrapper. Put this FIRST in ${CODEX_CONFIG_TOML()}, above`,
    '#    every [table] (below one it is a key of that table and Codex ignores it):',
    `notify = [${JSON.stringify(CODEX_NOTIFY_WRAPPER())}]`,
    '',
    '# Richer capture (per-tool events) is available via Codex lifecycle hooks.',
    '# To use them instead, add this to config.toml:',
    '#   [features]',
    '#   hooks = true',
    '# then re-run `aiot install --agent codex`, and trust the new hooks in Codex',
    '# with `/hooks` (Codex skips hooks you have not reviewed).',
  ].join('\n');
}

// The hooks snippet: one command hook per Codex lifecycle event, in the
// `hooks.json` form. Codex merges hooks.json with inline [hooks] in config.toml
// and warns at startup, so we write exactly one of them.
const HOOK_KIND_TO_CODEX_EVENT: Record<string, string> = {
  'permission-request': 'PermissionRequest',
  'post-tool-use': 'PostToolUse',
  'pre-compact': 'PreCompact',
  'pre-tool-use': 'PreToolUse',
  'session-end': 'SessionEnd',
  'session-start': 'SessionStart',
  stop: 'Stop',
  'subagent-stop': 'SubagentStop',
  'user-prompt-submit': 'UserPromptSubmit',
};

/**
 * Our hooks in Codex's documented shape (developers.openai.com/codex/hooks, and
 * `HookEventsToml` / `MatcherGroup` / `HookHandlerConfig` in codex-rs/protocol):
 * event → matcher groups → handlers, `command` a STRING that runs through a shell.
 *
 * `timeout` is in seconds. Codex waits 600 for a hook that names none, but only 1
 * for SessionEnd, whose maximum is 3.
 */
function codexHookEntries(bin: string): HookEntries {
  const hooks: HookEntries = {};
  for (const [kind, codexEvent] of Object.entries(HOOK_KIND_TO_CODEX_EVENT)) {
    const command = `${shellQuote(bin)} hook ${kind} --agent codex`;
    hooks[codexEvent] = [
      { hooks: [{ command, timeout: kind === 'session-end' ? 3 : 5, type: 'command' }] },
    ];
  }
  return hooks;
}

function renderHooksSnippet(bin: string): string {
  return JSON.stringify({ hooks: codexHookEntries(bin) }, null, 2);
}

// ── Auto-wire: detect / apply / remove ────────────────────────────────────────

const CODEX_NOTIFY_WRAPPER = () => join(codexHome(), NOTIFY_WRAPPER_NAME);
const CODEX_HOOKS_JSON = () => join(codexHome(), 'hooks.json');
const CODEX_CONFIG_TOML = () => join(codexHome(), 'config.toml');
// hooks.json ownership is structural (lib/config-wire.ts isOwnedHook); apply and
// remove share it, so they cannot disagree about what is ours.

function detectCodex(): boolean {
  return dirExists(codexHome());
}

const TRUST_STEP =
  'Codex skips new hooks until you trust them: open Codex, run `/hooks`, and trust the aiot entries';

function applyCodex(bin: string): string | null {
  try {
    if (codexHooksFeatureEnabled()) {
      mergeOwnedHooks(CODEX_HOOKS_JSON(), codexHookEntries(bin));
      return `merged into ${CODEX_HOOKS_JSON()}\n  NEXT STEP: ${TRUST_STEP}`;
    }
    return applyNotify(bin);
  } catch (err) {
    process.stderr.write(`Error wiring Codex: ${(err as Error).message}\n`);
    return null;
  }
}

/** Notify path: the wrapper script, and config.toml pointing at it. */
function applyNotify(bin: string): string {
  const wrapperPath = CODEX_NOTIFY_WRAPPER();
  const configPath = CODEX_CONFIG_TOML();
  const raw = existsSync(configPath) ? readFileSync(configPath, 'utf8') : null;
  let edit: NotifyEdit;
  try {
    edit = addNotify(raw ?? '', wrapperPath);
  } catch (err) {
    throw new Error(
      `${configPath}: ${(err as Error).message}.\nTo set it up by hand:\n${renderSnippet(bin)}`,
    );
  }
  if (edit.kind === 'taken') {
    if (edit.text !== null) {
      writeFileAtomic(configPath, edit.text);
    }
    const changed =
      edit.text === null
        ? 'Nothing was changed.'
        : 'Only the `notify` line aiot had left there was removed.';
    throw new Error(
      `${configPath} already sets \`notify = ${edit.current}\`, and Codex runs only one. ${changed}\n` +
        '  To capture Codex as well, do ONE of these:\n' +
        '  - use Codex hooks, which leave `notify` alone: put `hooks = true` under [features] in\n' +
        '    config.toml and run `aiot install --agent codex` again\n' +
        '  - have your own notify program also run this, with the JSON argument Codex gave it on stdin:\n' +
        `      ${shellQuote(bin)} hook ${NOTIFY_KIND} --agent codex\n` +
        '  - remove your `notify` line and run `aiot install --agent codex` again',
    );
  }

  // The wrapper first: a config.toml naming a script that does not exist yet would
  // make a Codex running right now fail its notification.
  writeFileAtomic(wrapperPath, notifyWrapper(bin), 0o755);
  chmodSync(wrapperPath, 0o755); // the umask applied to the mode above
  const actions = [`wrote ${wrapperPath}`];
  // Hooks of ours left from an earlier install would make `notify` stand down, and
  // with `hooks = false` they never run: one path wired, not two.
  if (removeOwnedHooks(CODEX_HOOKS_JSON())) {
    actions.push(`removed the aiot entries from ${CODEX_HOOKS_JSON()}`);
  }
  if (edit.kind === 'ok' && edit.text !== null) {
    createBackupIfAbsent(configPath);
    // A file we create is 0600: config.toml can hold credentials later.
    writeFileAtomic(configPath, edit.text, raw === null ? 0o600 : undefined);
    actions.push(`${raw === null ? 'created' : 'patched'} ${configPath}`);
  }
  return actions.join(', ');
}

/** Either path counts: which one install picks depends on the user's `[features]` flag. */
function codexWiring(): WiringState {
  const hooks = ownedHooksState(CODEX_HOOKS_JSON(), codexHookEntries('aiot'));
  if (hooks !== 'none') {
    // Entries in the shape earlier versions wrote are ours, but Codex never runs them.
    return hooksJsonRunsUs(readJsonFile(CODEX_HOOKS_JSON())) ? hooks : 'outdated';
  }
  const wrapper = CODEX_NOTIFY_WRAPPER();
  if (!existsSync(wrapper)) {
    return 'none';
  }
  // Earlier versions added `notify` at the end of config.toml, where it belongs to the last
  // [table] and never runs.
  const configPath = CODEX_CONFIG_TOML();
  const edit = addNotify(existsSync(configPath) ? readFileSync(configPath, 'utf8') : '', wrapper);
  const runs = edit.kind === 'chained' || (edit.kind === 'ok' && edit.text === null);
  return runs && isRenderedFor(readFileSync(wrapper, 'utf8'), notifyWrapper)
    ? 'current'
    : 'outdated';
}

function removeCodex(): RemoveOutcome {
  let outcome: RemoveOutcome = 'unchanged';
  // Two independent files: a failure in one must not leave the other wired.
  for (const step of [() => removeOwnedHooks(CODEX_HOOKS_JSON()), removeCodexNotify]) {
    try {
      if (step() && outcome === 'unchanged') {
        outcome = 'removed';
      }
    } catch (err) {
      process.stderr.write(`Error removing Codex hooks: ${(err as Error).message}\n`);
      outcome = 'failed';
    }
  }
  return outcome;
}

function removeCodexNotify(): boolean {
  const configPath = CODEX_CONFIG_TOML();
  let changed = false;
  if (existsSync(configPath)) {
    const edit = removeNotify(readFileSync(configPath, 'utf8'));
    if (edit.kind === 'chained') {
      // Deleting the wrapper under it would make that program fail every turn.
      throw new Error(
        `another program's \`notify\` in ${configPath} runs ${CODEX_NOTIFY_WRAPPER()}. ` +
          'Take it out of that line, then run `aiot uninstall` again',
      );
    }
    if (edit.kind === 'ok' && edit.text !== null) {
      if (edit.text.trim() === '' && !existsSync(`${configPath}${BACKUP_SUFFIX}`)) {
        rmSync(configPath, { force: true }); // install created it and nothing was added since
      } else {
        writeFileAtomic(configPath, edit.text);
        removeBackup(configPath);
      }
      changed = true;
    }
  }
  if (existsSync(CODEX_NOTIFY_WRAPPER())) {
    rmSync(CODEX_NOTIFY_WRAPPER(), { force: true });
    changed = true;
  }
  return changed;
}

export const codexAdapter: HookAdapter = {
  agentType: 'CODEX',

  installConfig(): AdapterInstallConfig {
    const hooksOn = codexHooksFeatureEnabled();
    return {
      agentName: 'Codex CLI',
      apply: applyCodex,
      detect: detectCodex,
      hookKinds: Object.keys(CODEX_EVENT_TYPE),
      remove: removeCodex,
      renderSnippet: hooksOn ? renderHooksSnippet : renderSnippet,
      settingsHint: hooksOn
        ? `Codex lifecycle hooks are enabled ([features] hooks = true). Write this to ~/.codex/hooks.json. ${TRUST_STEP}:`
        : 'Wire Codex `notify` to the telemetry binary:',
      wiring: codexWiring,
    };
  },

  isHookKind(value: string): boolean {
    return value in CODEX_EVENT_TYPE;
  },

  mapBatch,

  mapPayload,

  transcriptTarget(kind: string, raw: Record<string, unknown>): TranscriptTarget | null {
    if (CODEX_EVENT_TYPE[kind] !== 'Stop' && CODEX_EVENT_TYPE[kind] !== 'SessionEnd') {
      return null;
    }
    // Hooks path: Codex hands us `transcript_path` directly. No scan fallback —
    // see rolloutForHook for why guessing is worse than shipping nothing.
    if (kind !== NOTIFY_KIND) {
      return hookAdapter.transcriptTarget(kind, raw);
    }
    // When the notify path has stood down, it must stand down completely: writing
    // a ship marker here would upload a transcript keyed to the scanned rollout's
    // session id, which need not be the id the hooks path is using.
    if (codexHooksWired()) {
      return null;
    }
    // notify path: find the rollout JSONL ourselves. Codex emits no session-end
    // signal there, so this fires every turn-complete and the (growing) rollout is
    // re-uploaded under the same session id, converging on the full conversation.
    const loc = locateRollout(raw);
    return loc ? { sessionId: loc.sessionId, transcriptPath: loc.path } : null;
  },
};
