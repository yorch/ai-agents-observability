import { type Dirent, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import {
  type Event,
  type EventType,
  type ToolInfo,
  toolActionFor,
  toolCategory,
  toolTargetHash,
} from '@ai-agents-observability/schemas';

import { fieldBytes } from '../lib/bytes';
import { clientInfo } from '../lib/client-info';
import {
  dirExists,
  homeDir,
  ownedPluginState,
  PLUGIN_FILE_NAME,
  removeOwnedPlugin,
  writeOwnedPlugin,
} from '../lib/config-wire';
import { isRecord, optionalNonNegativeInt } from '../lib/fields';
import { userIdClaim } from '../lib/identity';
import { sessionUuid } from '../lib/session-id';
import { uuidv7 } from '../lib/uuid';
import type {
  AdapterInstallConfig,
  ConformantEvent,
  HookAdapter,
  RemoveOutcome,
  TranscriptTarget,
} from './index';

// opencode adapter (P8-004) — the validating SECOND HookAdapter, used to confirm
// the seam from P8-003 holds for an agent that is not Claude Code.
//
// opencode (https://opencode.ai, open-source) drives telemetry through its plugin
// event bus. A thin opencode plugin shells out to `aiot hook <kind>
// --agent opencode`, piping the event JSON on stdin — the same transport contract
// the Claude Code hook uses. This adapter translates opencode's event payloads
// into the canonical ConformantEvent shape; the transport (queue/flusher/shipper)
// is unchanged and carries no opencode-specific code.
//
// Lifecycle mapping (opencode event → canonical EventType):
//   session-start       → SessionStart   (session.created)
//   user-prompt-submit  → UserPromptSubmit (chat.message)
//   pre-tool-use        → PreToolUse     (tool.execute.before)
//   post-tool-use       → PostToolUse    (tool.execute.after)
//   session-idle        → Stop           (session.idle — assistant finished)
//   session-end         → SessionEnd     (session.deleted)
// opencode events with no canonical equivalent are dropped by the plugin (not
// invented here) — we never synthesize a non-schema event_type.

const OPENCODE_EVENT_TYPE: Record<string, EventType> = {
  'post-tool-use': 'PostToolUse',
  'pre-tool-use': 'PreToolUse',
  'session-end': 'SessionEnd',
  'session-idle': 'Stop',
  'session-start': 'SessionStart',
  'user-prompt-submit': 'UserPromptSubmit',
};

// opencode's storage root. Sessions live under
// `<root>/storage/session/<projectId>/<sessionId>.json` with the conversation
// itself in sibling per-message directories named after the session id, so we
// locate BY NAME at bounded depth rather than hard-coding a layout that has
// already changed once since P8-004.
function opencodeStorageRoot(): string {
  if (process.env.OPENCODE_DATA) {
    return process.env.OPENCODE_DATA;
  }
  const dataHome = process.env.XDG_DATA_HOME ?? join(homeDir(), '.local', 'share');
  return join(dataHome, 'opencode', 'storage');
}

/** The directory holding this session's records, or null. Never throws. */
export function locateSessionStorage(sessionId: string): string | null {
  const root = opencodeStorageRoot();
  if (!existsSync(root)) {
    return null;
  }
  return findDirNamed(root, sessionId, 0);
}

function findDirNamed(dir: string, name: string, depth: number): string | null {
  if (depth > 3) {
    return null;
  }
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  // Sorted so the match is deterministic across machines, and symlinks are
  // skipped so a link inside the agent's storage cannot send the walk (and the
  // upload that follows it) into an arbitrary tree.
  for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) {
      continue;
    }
    if (entry.name === name) {
      return join(dir, entry.name);
    }
    const nested = findDirNamed(join(dir, entry.name), name, depth + 1);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function str(value: unknown, fallback: string): string {
  return typeof value === 'string' && value.length > 0 ? value : fallback;
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

// Build the structured `tool` block from an opencode tool event. opencode tool
// names are bare (`bash`, `edit`, `read`) or `<provider>_<tool>` for plugins;
// the agent_type prefix that disambiguates `opencode:Edit` from `claude_code:Edit`
// (P8-001) is applied at QUERY time, not here, so names stay raw.
function buildToolInfo(raw: Record<string, unknown>): ToolInfo {
  const name = str(raw.tool ?? raw.tool_name, 'unknown');
  const input = raw.args ?? raw.tool_input ?? null;
  const output = raw.result ?? raw.output ?? raw.tool_response ?? null;

  return {
    // opencode's tool args carry `path` / `command` under the same names Claude
    // Code uses, so the shared capture helpers apply unchanged (P13-003).
    action: toolActionFor(input),
    // opencode's own MCP-provided tools carry no reliable name marker (unlike
    // Claude Code's mcp__ prefix), so mcp_server/mcp_tool stay null below and
    // category is derived from the name alone.
    category: toolCategory('OPENCODE', name),
    // Neither opencode's `tool.execute.after` bus-event properties nor its
    // Plugin `tool.execute.after` hook (checked against the current plugin
    // type definitions, P14-010) document a duration/timing field, so this key
    // is read defensively rather than on documented evidence. `num()` (below)
    // would coerce that near-certain absence to a measured 0; read it with the
    // nullable helper instead so it stays unknown.
    duration_ms: optionalNonNegativeInt(raw.duration_ms),
    exit_status: typeof raw.exit_status === 'number' ? raw.exit_status : null,
    input_bytes: fieldBytes(input),
    input_hash: null,
    mcp_server: null,
    mcp_tool: null,
    name,
    output_bytes: fieldBytes(output),
    skill: null,
    slash_command: null,
    subagent_type: null,
    target_hash: toolTargetHash(input),
    // No per-call join key adopted for this agent — see the note in
    // `stdin-hook-factory.ts`'s buildGenericToolInfo (P14-006).
    tool_use_id: null,
    was_denied: raw.denied === true || raw.was_denied === true,
    was_interrupted: raw.was_interrupted === true,
  };
}

// opencode events can carry model + token usage (its plugin exposes usage on the
// assistant message). When present, attach an `llm` block so ingest prices the
// usage against the opencode price table (P8-002).
function buildLlm(raw: Record<string, unknown>): Event['llm'] | undefined {
  const model = raw.model ?? raw.modelID;
  if (typeof model !== 'string' || model.length === 0) {
    return undefined;
  }
  const usage = isRecord(raw.tokens) ? raw.tokens : isRecord(raw.usage) ? raw.usage : {};
  const cache = isRecord(usage.cache) ? usage.cache : {};
  return {
    cache_creation_tokens: num(usage.cache_creation ?? cache.write),
    cache_read_tokens: num(usage.cache_read ?? cache.read),
    cost_usd: 0, // computed ingest-side from the opencode price table
    input_tokens: num(usage.input),
    model,
    output_tokens: num(usage.output) + num(usage.reasoning),
  };
}

function mapPayload(kind: string, raw: Record<string, unknown>): ConformantEvent {
  const eventType = OPENCODE_EVENT_TYPE[kind] ?? 'Notification';
  // opencode session ids are `ses_`-prefixed, NOT UUIDs. Passing them through
  // meant every real opencode event failed EventSchema at ingest and was dropped
  // (P12-002) — the adapter's own tests used UUID-shaped fixtures and never saw it.
  const sessionId = sessionUuid('OPENCODE', raw.sessionID ?? raw.session_id);
  const cwd = str(raw.directory ?? raw.cwd, process.cwd());
  const isToolEvent = eventType === 'PreToolUse' || eventType === 'PostToolUse';
  const llm = buildLlm(raw);

  return {
    agent_type: 'OPENCODE',
    client: clientInfo(),
    event_id: uuidv7(),
    event_type: eventType,
    ...(llm ? { llm } : {}),
    metadata: {},
    redaction_flags: [],
    schema_version: 1,
    session_context: {
      cwd,
      git: null,
      is_resume: false,
      mode: 'normal',
    },
    session_id: sessionId,
    ...(isToolEvent ? { tool: buildToolInfo(raw) } : {}),
    ts: new Date().toISOString(),
    user_id_claim: userIdClaim(),
  } as Event;
}

/**
 * The plugin module, checked against @opencode-ai/plugin 1.19.
 *
 * opencode has two surfaces and the module needs both: named hooks (`chat.message`,
 * `tool.execute.*`, called as `(input, output)`) and the `event` bus. The tool hooks
 * never appear on the bus. `session.idle` says only which session finished, so the
 * usage is collected from the assistant messages (`message.updated`, repeated as a
 * message streams, final once `time.completed` is set) and sent with the idle: one
 * Stop per model, each message once.
 *
 * Observe-only: nothing is awaited, returned or changed, and a hook that cannot be
 * spawned is ignored. No prompt or reply text is sent.
 */
function renderSnippet(bin: string): string {
  return `// ~/.config/opencode/plugin/aiot-telemetry.ts
import { spawn } from "node:child_process";
import type { Plugin } from "@opencode-ai/plugin";

export const telemetry: Plugin = async ({ directory }) => {
  const send = (kind: string, payload: Record<string, unknown>) => {
    try {
      const p = spawn(${JSON.stringify(bin)}, ['hook', kind, '--agent', 'opencode'], {
        stdio: ['pipe', 'ignore', 'ignore'],
        detached: true,
      });
      p.on('error', () => {});
      p.stdin.on('error', () => {});
      p.stdin.end(JSON.stringify({ directory, ...payload }));
      p.unref();
    } catch {
      // Telemetry must never break the agent: swallow and continue.
    }
  };

  // Usage of finished assistant messages, per session, until the session goes idle.
  const unsent = new Map<string, Map<string, any>>();
  const sent = new Set<string>();

  const idle = (sessionID: string) => {
    const byModel = new Map<string, any>();
    for (const [id, m] of unsent.get(sessionID) ?? []) {
      sent.add(id);
      const sum = byModel.get(m.modelID) ?? { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
      sum.input += m.tokens?.input ?? 0;
      sum.output += m.tokens?.output ?? 0;
      sum.reasoning += m.tokens?.reasoning ?? 0;
      sum.cache.read += m.tokens?.cache?.read ?? 0;
      sum.cache.write += m.tokens?.cache?.write ?? 0;
      byModel.set(m.modelID, sum);
    }
    unsent.delete(sessionID);
    if (byModel.size === 0) send('session-idle', { sessionID });
    for (const [modelID, tokens] of byModel) send('session-idle', { sessionID, modelID, tokens });
  };

  return {
    'chat.message': async (input: any) => {
      send('user-prompt-submit', { sessionID: input.sessionID });
    },
    'tool.execute.before': async (input: any, output: any) => {
      send('pre-tool-use', { sessionID: input.sessionID, tool: input.tool, args: output?.args });
    },
    'tool.execute.after': async (input: any, output: any) => {
      send('post-tool-use', {
        sessionID: input.sessionID,
        tool: input.tool,
        args: input.args,
        result: output?.output ?? output?.content,
        exit_status: output?.metadata?.exit,
      });
    },
    event: async ({ event }: any) => {
      const { info, sessionID } = event.properties ?? {};
      if (event.type === 'message.updated') {
        if (info?.role !== 'assistant' || !info.time?.completed || sent.has(info.id)) return;
        const session = unsent.get(info.sessionID) ?? new Map();
        unsent.set(info.sessionID, session.set(info.id, info));
      } else if (event.type === 'session.idle') {
        idle(sessionID);
      } else if (event.type === 'session.created') {
        send('session-start', { sessionID: info?.id });
      } else if (event.type === 'session.deleted') {
        send('session-end', { sessionID: info?.id });
      }
    },
  };
};
`;
}

// ── Auto-wire: detect / apply / remove ────────────────────────────────────────

const OPENCODE_CONFIG_DIR = () => join(homeDir(), '.config', 'opencode');
const OPENCODE_PLUGIN_DIR = () => join(OPENCODE_CONFIG_DIR(), 'plugin');
const OPENCODE_PLUGIN_FILE = () => join(OPENCODE_PLUGIN_DIR(), PLUGIN_FILE_NAME);
/** Where earlier versions wrote the plugin. */
const OPENCODE_LEGACY_FILES = () => [join(OPENCODE_PLUGIN_DIR(), 'telemetry.ts')];

function detectOpencode(): boolean {
  return dirExists(OPENCODE_CONFIG_DIR());
}

function applyOpencode(bin: string): string | null {
  const pluginFile = OPENCODE_PLUGIN_FILE();
  try {
    writeOwnedPlugin(pluginFile, renderSnippet(bin), OPENCODE_LEGACY_FILES());
    return `wrote ${pluginFile}`;
  } catch (err) {
    process.stderr.write(`Error wiring opencode: ${(err as Error).message}\n`);
    return null;
  }
}

function removeOpencode(): RemoveOutcome {
  const pluginFile = OPENCODE_PLUGIN_FILE();
  try {
    return removeOwnedPlugin(pluginFile, OPENCODE_LEGACY_FILES()) ? 'removed' : 'unchanged';
  } catch (err) {
    process.stderr.write(`Error removing opencode plugin: ${(err as Error).message}\n`);
    return 'failed';
  }
}

export const opencodeAdapter: HookAdapter = {
  agentType: 'OPENCODE',

  installConfig(): AdapterInstallConfig {
    return {
      agentName: 'opencode',
      apply: applyOpencode,
      detect: detectOpencode,
      hookKinds: Object.keys(OPENCODE_EVENT_TYPE),
      remove: removeOpencode,
      renderSnippet,
      settingsHint: 'Add an opencode plugin (~/.config/opencode/plugin/aiot-telemetry.ts):',
      wiring: () =>
        ownedPluginState(OPENCODE_PLUGIN_FILE(), renderSnippet, OPENCODE_LEGACY_FILES()),
    };
  },

  isHookKind(value: string): boolean {
    return value in OPENCODE_EVENT_TYPE;
  },

  mapPayload,

  // INTERFACE FINDING (P8-004), CLOSED IN P12-009: opencode stores conversation
  // history as a directory of per-message JSON under
  // ~/.local/share/opencode/storage, not a single .jsonl file like Claude Code.
  // The shipper reads a single file, so this returned null from P8-004 until
  // P12-009.
  //
  // The fix is not in the interface — it stays `TranscriptTarget | null` — but in
  // the shipper, which now collates a DIRECTORY target into one JSONL before
  // reading it (lib/transcript-collate.ts). That rule is agent-neutral, and the
  // collation happens in the shipper process, never on the hook's hot path.
  transcriptTarget(kind: string, raw: Record<string, unknown>): TranscriptTarget | null {
    const eventType = OPENCODE_EVENT_TYPE[kind];
    if (eventType !== 'Stop' && eventType !== 'SessionEnd') {
      return null;
    }
    const native = raw.sessionID ?? raw.session_id;
    if (typeof native !== 'string' || native.length === 0) {
      return null;
    }
    const dir = locateSessionStorage(native);
    if (!dir) {
      return null;
    }
    return { sessionId: sessionUuid('OPENCODE', native), transcriptPath: dir };
  },
};
