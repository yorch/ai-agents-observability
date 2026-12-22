import { fieldBytes } from './bytes';
import { isPlainRecord } from './fields';

// Parser for OpenAI Codex CLI "rollout" session logs (P8-007). Codex's only
// stable extension point is its `notify` program, which fires once per turn
// (agent-turn-complete) and carries no per-tool or token data. The rich record
// — tool calls, token usage, the full conversation — lives in the per-session
// rollout JSONL under `~/.codex/sessions/…/rollout-<ts>-<uuid>.jsonl`.
//
// This module is the PURE core: it turns already-parsed rollout records into
// agent-neutral tool-call descriptors + cumulative usage. All file I/O, cursor
// state, and Event assembly live in the adapter (adapters/codex.ts); keeping the
// parsing pure makes the version-sensitive rollout format unit-testable.
//
// The rollout schema has shifted across Codex versions (older = flat records,
// newer = a `{ type, payload }` envelope), and MCP/provider tools vary, so every
// extraction here is defensive: recognized shapes are read, everything else is
// skipped. The raw rollout is always shipped as the transcript, so unrecognized
// records are never lost — only their derived counts.

export type CodexToolCall = {
  name: string;
  inputBytes: number;
  outputBytes: number;
  /** Null when the output does not say: see {@link codexExitStatus}. */
  exitStatus: number | null;
  wasDenied: boolean;
};

export type CodexUsage = {
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
};

export type RolloutParse = {
  toolCalls: CodexToolCall[];
  // Latest CUMULATIVE usage seen in these records. Codex's `token_count` event is
  // a running session total, so the adapter diffs this against the stored cursor
  // to get the per-turn delta (never sums totals — that would overcount).
  cumulativeUsage: CodexUsage | null;
  /**
   * When the user sent each message in these records, null where the record does not say. From
   * `user_message` events only: a `message` with role `user` is also how Codex hands the model
   * its own context (AGENTS.md, the environment), which nobody typed. Never the text.
   */
  userMessageTimes: (string | null)[];
};

function numOr0(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

/**
 * A tool call's exit status, from whatever Codex handed back as its output, or null
 * when that does not carry one. Codex has no exit-code FIELD on its PostToolUse hook
 * or its rollout, only these shapes of the output itself:
 *
 *   "Exit code: N\\nWall time: ..."                      shell, as the model sees it
 *   "Chunk ID: ...\\nWall time: ...\\nProcess exited with code N\\n...\\nOutput:\\n..."
 *                                                      unified exec, in the rollout
 *   {"output": ..., "metadata": {"exit_code": N}}      older versions, often as a string
 *   { content, isError }                               an MCP result
 *
 * Unified exec gives its HOOK the bare command output, so there the status is unknown.
 * Only the header is searched, never the command's own output.
 */
export function codexExitStatus(output: unknown): number | null {
  if (typeof output === 'string') {
    const shell = /^Exit code: (-?\d{1,9})\n/.exec(output);
    if (shell) {
      return Number(shell[1]);
    }
    if (/^(Chunk ID|Wall time): /.test(output)) {
      const header = output.slice(0, output.indexOf('\nOutput:') + 1);
      const exited = /^Process exited with code (-?\d{1,9})$/m.exec(header);
      return exited ? Number(exited[1]) : null;
    }
    if (!output.startsWith('{') || !output.includes('"exit_code"')) {
      return null;
    }
    try {
      return codexExitStatus(JSON.parse(output));
    } catch {
      return null;
    }
  }
  if (!isPlainRecord(output)) {
    return null;
  }
  const code = isPlainRecord(output.metadata) ? output.metadata.exit_code : output.exit_code;
  if (typeof code === 'number' && Number.isInteger(code)) {
    return code;
  }
  return typeof output.isError === 'boolean' ? Number(output.isError) : null;
}

/**
 * Whether an output is Codex saying that the call was not run: refused by the user or by
 * policy. The words Codex puts there itself, at the start:
 *
 *   exec command rejected by user | patch rejected by user | rejected by user
 *   exec command rejected: <reason> | `<command>` rejected: blocked by policy
 *   user rejected MCP tool call | user cancelled MCP tool call
 *   approval policy is Never; reject command ...
 *
 * An output with an exit status is from a call that ran, whatever it printed.
 */
const REFUSAL =
  /^(?:(?:(?:exec )?command |patch )?rejected(?: by (?:the )?user\b|: )|`[^`]*` rejected: |user (?:rejected|cancelled) MCP tool call\b|approval policy is \w+; reject)/i;

function isCodexRefusal(output: unknown): boolean {
  return (
    typeof output === 'string' &&
    codexExitStatus(output) === null &&
    REFUSAL.test(output.trimStart())
  );
}

// Unwrap a rollout line into { type, body }. Newer Codex wraps the real record in
// a `{ type, payload }` envelope; older versions are flat. Tolerate both.
function unwrap(rec: Record<string, unknown>): { type: string; body: Record<string, unknown> } {
  if (isPlainRecord(rec.payload)) {
    return {
      body: rec.payload,
      type: (str(rec.payload.type) ?? str(rec.type) ?? '').toLowerCase(),
    };
  }
  return { body: rec, type: (str(rec.type) ?? '').toLowerCase() };
}

// Pull a usage block out of any of the shapes Codex has used:
//   { input_tokens, output_tokens, cached_input_tokens }
//   { info: { total_token_usage: { input_tokens, … } } }
//   { usage: { input_tokens, … } }
// Returns token counts only; the model is owned by parseRolloutRecords (it lives
// on different records than the usage block), so it's attached there once.
function extractUsage(body: Record<string, unknown>): Omit<CodexUsage, 'model'> | null {
  const info = isPlainRecord(body.info) ? body.info : undefined;
  const candidates: unknown[] = [
    body,
    info?.total_token_usage,
    info?.last_token_usage,
    body.usage,
    body.total_token_usage,
  ];
  for (const c of candidates) {
    if (!isPlainRecord(c)) {
      continue;
    }
    const input = c.input_tokens ?? c.input;
    const output = c.output_tokens ?? c.output;
    if (typeof input === 'number' || typeof output === 'number') {
      return {
        cacheReadTokens: numOr0(c.cached_input_tokens ?? c.cache_read_tokens ?? c.cache_read),
        cacheWriteTokens: numOr0(c.cache_creation_tokens ?? c.cache_write_tokens ?? c.cache_write),
        inputTokens: numOr0(input),
        outputTokens: numOr0(output),
      };
    }
  }
  return null;
}

export function parseRolloutRecords(records: unknown[]): RolloutParse {
  const byCallId = new Map<string, CodexToolCall>();
  const ordered: CodexToolCall[] = [];
  let model: string | null = null;
  let cumulative: Omit<CodexUsage, 'model'> | null = null;
  const userMessageTimes: (string | null)[] = [];

  for (const rec of records) {
    if (!isPlainRecord(rec)) {
      continue;
    }
    const { type, body } = unwrap(rec);

    // Model surfaces on session_meta / turn_context records.
    model = str(body.model) ?? str(body.model_id) ?? model;

    if (type === 'user_message') {
      const ms = Date.parse(str(rec.timestamp) ?? '');
      userMessageTimes.push(Number.isNaN(ms) ? null : new Date(ms).toISOString());
      continue;
    }

    const isOutput =
      type.includes('function_call_output') ||
      (str(body.call_id) !== null && body.output !== undefined && str(body.name) === null);
    if (isOutput) {
      const id = str(body.call_id);
      const call = id ? byCallId.get(id) : undefined;
      if (call) {
        call.exitStatus = codexExitStatus(body.output ?? body.result) ?? call.exitStatus;
        call.outputBytes += fieldBytes(body.output ?? body.result);
        if (isCodexRefusal(body.output)) {
          call.wasDenied = true;
        }
      }
      continue;
    }

    const isCall =
      (type.includes('function_call') && !type.includes('output')) ||
      (str(body.name) !== null && (body.arguments !== undefined || str(body.call_id) !== null));
    if (isCall) {
      const call: CodexToolCall = {
        exitStatus: null,
        inputBytes: fieldBytes(body.arguments ?? body.input ?? body.args),
        name: str(body.name) ?? 'unknown',
        outputBytes: 0,
        wasDenied: false,
      };
      const id = str(body.call_id);
      if (id) {
        byCallId.set(id, call);
      }
      ordered.push(call);
      continue;
    }

    if (
      type.includes('token') ||
      type.includes('usage') ||
      body.input_tokens !== undefined ||
      body.output_tokens !== undefined
    ) {
      const usage = extractUsage(body);
      if (usage) {
        cumulative = usage;
      }
    }
  }

  return {
    cumulativeUsage: cumulative ? { ...cumulative, model } : null,
    toolCalls: ordered,
    userMessageTimes,
  };
}

// Per-turn usage = current cumulative − previously-seen cumulative.
//
// A counter that went BACKWARDS means the cumulative total was reset (a restarted
// session, a rotated rollout). Re-baseline in that case — treat the current
// reading as the whole delta — rather than clamping each field to zero, which
// silently swallowed every token counted since the reset.
export function usageDelta(prev: CodexUsage | null, current: CodexUsage | null): CodexUsage | null {
  if (!current) {
    return null;
  }
  if (!prev) {
    return current;
  }
  const wasReset =
    current.inputTokens < prev.inputTokens ||
    current.outputTokens < prev.outputTokens ||
    current.cacheReadTokens < prev.cacheReadTokens ||
    current.cacheWriteTokens < prev.cacheWriteTokens;
  if (wasReset) {
    return { ...current, model: current.model ?? prev.model };
  }
  return {
    cacheReadTokens: current.cacheReadTokens - prev.cacheReadTokens,
    cacheWriteTokens: current.cacheWriteTokens - prev.cacheWriteTokens,
    inputTokens: current.inputTokens - prev.inputTokens,
    model: current.model ?? prev.model,
    outputTokens: current.outputTokens - prev.outputTokens,
  };
}
