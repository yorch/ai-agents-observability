import type { Event } from '@ai-agents-observability/schemas';
import type { WiringState } from '../lib/config-wire';
import { log } from '../lib/log';

import { claudeCodeAdapter } from './claude-code';
import { codexAdapter } from './codex';
import { copilotAdapter } from './copilot';
import { geminiCliAdapter } from './gemini-cli';
import { ompAdapter } from './omp';
import { opencodeAdapter } from './opencode';
import { piAdapter } from './pi';

// A hook adapter translates one agent's native hook protocol into the
// agent-neutral transport (queue → flusher → ingest; ship marker → shipper).
// The transport (queue.ts, flusher.ts, shipper.ts, retry/abandon) never branches
// on agent — everything agent-specific lives behind this contract.
//
// VALIDATED (P8-003 → P8-004): the interface held unchanged across a real second
// adapter (opencode). It was extended ONCE, with the optional `mapBatch`, for the
// third adapter (codex, P8-007): Codex's `notify` fires once per turn but the
// turn's tool calls + usage live in a separate rollout file, so one invocation
// legitimately yields N events. Adding it as OPTIONAL kept claude-code/opencode
// byte-for-byte identical (they emit one event per hook and omit it).

export type ConformantEvent = Event;

/**
 * One slice of an adapter's bulk work (see `HookAdapter.tail`). `commit` records the
 * adapter's own progress (a cursor) and is called only once `events` are durably
 * queued.
 */
export type TailChunk = { events: ConformantEvent[]; commit(): void };

/** Where a terminal (stop) event's transcript lives, for the shipper. */
export type TranscriptTarget = { sessionId: string; transcriptPath: string };

/** Metadata the `install` command needs to wire the agent's hooks. */
export type RemoveOutcome = 'removed' | 'unchanged' | 'failed';

export type AdapterInstallConfig = {
  agentName: string;
  /** Hook kinds the agent emits / we register. */
  hookKinds: readonly string[];
  /** Human hint shown before the snippet (where the config goes). */
  settingsHint: string;
  /** Render the agent-native config that wires `<bin> hook <kind>`. */
  renderSnippet(bin: string): string;
  /**
   * Detect whether the agent is installed on this machine (config dir exists).
   * Used by `aiot install` to decide which agents to offer for auto-wiring.
   * Returns false when the agent's config directory is absent.
   */
  detect?: () => boolean;
  /**
   * Write the hook config into the agent's config file(s), merging with any
   * existing user config. Idempotent: calling twice produces the same result.
   * Creates a `.aiot-backup` of any existing user config file before first
   * modification. Returns a human-readable status string on success, or null
   * on failure (with an error written to stderr).
   */
  apply?(bin: string): string | null;
  /**
   * Remove aiot's hook config from the agent's config file(s), preserving
   * any user-defined hooks. Reports whether it changed anything: `removed`,
   * `unchanged` (nothing of ours was wired), or `failed` (error on stderr).
   */
  remove?(): RemoveOutcome;
  /**
   * Whether what an earlier `aiot install` wrote still covers what `apply` writes today. For
   * `aiot status` only, never the hook path. May throw on an unreadable config.
   */
  wiring?(): WiringState;
};

export interface HookAdapter {
  /** Canonical agent_type stamped on events (matches AgentTypeSchema). */
  readonly agentType: string;
  /** Metadata for the install command. */
  installConfig(): AdapterInstallConfig;
  /** True if `value` is a hook kind this adapter handles. */
  isHookKind(value: string): boolean;
  /**
   * Optional: translate ONE hook invocation into MANY events. When present and it
   * returns a non-null array, the transport enqueues every event and skips
   * `mapPayload`; returning null falls back to the single-event `mapPayload`. Added
   * for codex (P8-007), whose per-turn `notify` expands into the turn's tool calls
   * + a usage-bearing Stop read from the rollout file.
   */
  mapBatch?(kind: string, raw: Record<string, unknown>): ConformantEvent[] | null;
  /** Translate a raw stdin hook payload for `kind` into a ConformantEvent. */
  mapPayload(kind: string, raw: Record<string, unknown>): ConformantEvent;
  /**
   * Optional: bulk events for a hook whose side channel can be large (Claude Code's
   * SessionEnd, with a cold transcript). The transport queues the primary event
   * (`mapPayload`/`mapBatch`) and writes the ship marker FIRST, then pulls chunks
   * from here, queues each in its own short transaction, and calls `commit()` after
   * it, so a hook killed part-way keeps what is queued and the next run resumes at
   * the last commit. Stop pulling = return: the generator must check
   * `opts.shouldStop()` before doing more work (it is the hook's time box).
   */
  tail?(
    kind: string,
    raw: Record<string, unknown>,
    opts: { chunkSize: number; shouldStop(): boolean },
  ): Generator<TailChunk, void, void>;
  /** For a terminal event, the transcript to ship (null when none applies). */
  transcriptTarget(kind: string, raw: Record<string, unknown>): TranscriptTarget | null;
}

/**
 * Every adapter, keyed by its `--agent` CLI name.
 *
 * Exported so a cross-cutting test can sweep ALL of them rather than the ones its
 * author remembered — `metadata-content-free.test.ts` (P14-008) enumerates this
 * registry, so a newly-added agent is covered the moment it is registered here.
 */
export const ADAPTERS: Record<string, HookAdapter> = {
  'claude-code': claudeCodeAdapter,
  codex: codexAdapter,
  copilot: copilotAdapter,
  'gemini-cli': geminiCliAdapter,
  omp: ompAdapter,
  opencode: opencodeAdapter,
  pi: piAdapter,
};

export const DEFAULT_ADAPTER = 'claude-code';

/**
 * Select an adapter by agent name; falls back to the default (claude-code).
 * The registry keys are the lowercase-hyphen CLI names (`--agent codex`), but the
 * canonical `agent_type` is UPPER_SNAKE (`CODEX`, `CLAUDE_CODE`) — so normalize the
 * input to lowercase-hyphen, letting either form resolve to the same adapter.
 */
export function selectAdapter(agent: string = DEFAULT_ADAPTER): HookAdapter {
  const key = agent.toLowerCase().replaceAll('_', '-');
  const adapter = ADAPTERS[key];
  if (!adapter) {
    // Never an error (a hook always exits 0), but a typo in a hook command would
    // otherwise file another agent's events under Claude Code without a trace.
    log('warn', 'hook.unknown_agent', { agent, using: DEFAULT_ADAPTER });
  }
  return adapter ?? claudeCodeAdapter;
}
