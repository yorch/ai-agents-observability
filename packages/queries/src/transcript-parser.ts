export type TokenUsage = {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
};

export type ToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input: unknown;
};

export type ToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: unknown;
  /** The tool reported failure (`is_error: true` on the result block). */
  isError?: boolean;
  toolName?: string;
};

export type TextBlock = {
  type: 'text';
  text: string;
};

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | { type: string; [key: string]: unknown };

export type ParsedLine =
  | { kind: 'user-message'; content: string; timestamp?: string; src: unknown }
  | {
      kind: 'tool-results';
      results: ToolResultBlock[];
      /**
       * Text blocks that rode on the same user line as the results (an
       * interruption note, typically). Kept so the line is not silently lost;
       * not counted as a prompt.
       */
      note?: string;
      timestamp?: string;
      src: unknown;
    }
  | {
      kind: 'assistant-turn';
      blocks: ContentBlock[];
      usage?: TokenUsage;
      model?: string;
      timestamp?: string;
      src: unknown;
    }
  | { kind: 'metadata'; lineType: string; src: unknown };

export type TranscriptStats = {
  userTurns: number;
  assistantTurns: number;
  toolCalls: number;
  outputTokens: number;
  models: string[];
  firstTimestamp?: string;
  lastTimestamp?: string;
};

// Claude Code writes these as a user line when the person interrupts a turn.
// They are not prompts: render them as the muted note shape (a tool-results
// line with no results), and keep them out of the user-turn count.
const INTERRUPT_MARKER = /^\[Request interrupted by user( for tool use)?\]$/;

function interruptNote(note: string, src: unknown, timestamp: string | undefined): ParsedLine {
  return {
    kind: 'tool-results',
    note,
    results: [],
    src,
    ...(timestamp !== undefined && { timestamp }),
  };
}

type Rec = Record<string, unknown>;

/** What a parser remembers between lines. Every field is a join key from an earlier line. */
type ParserState = {
  /** Usage already given out, by Claude Code message id. */
  claudeUsage: Map<string, TokenUsage>;
  /** Codex names the model on `turn_context`, not on the message. */
  codexModel: string | undefined;
  /** Gemini re-appends a message when it grows; what was already emitted for each id. */
  gemini: Map<string, { calls: Set<string>; results: Set<string>; text: string }>;
  /** opencode keeps the role on the message record and the content on separate part records. */
  opencode: Map<string, OpencodeMessage>;
  opencodeLast: OpencodeMessage | undefined;
  toolNames: Map<string, string>;
};

type OpencodeMessage = {
  model: string | undefined;
  role: 'assistant' | 'user';
  timestamp: string | undefined;
  /** Attached to the first assistant part, then cleared, so stats count it once. */
  usage: TokenUsage | undefined;
};

function isRec(v: unknown): v is Rec {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function strOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function numOf(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

const MIN_TIME = Date.UTC(2000, 0, 1);
const MAX_TIME = Date.UTC(2100, 0, 1);

/**
 * The first usable timestamp, as ISO 8601. Epoch numbers may be seconds or milliseconds. A
 * value that is not a plausible date is dropped rather than passed on: Postgres, the MCP
 * output schema and the browser's formatter each fail on a bad one in their own way.
 */
function timeOf(...candidates: unknown[]): string | undefined {
  for (const c of candidates) {
    let ms = Number.NaN;
    if (typeof c === 'string') {
      ms = Date.parse(c);
    } else if (typeof c === 'number') {
      ms = c < 1e11 ? c * 1000 : c;
    }
    if (ms >= MIN_TIME && ms < MAX_TIME) {
      return typeof c === 'string' && /^\d{4}-\d\d-\d\dT.*Z$/.test(c)
        ? c
        : new Date(ms).toISOString();
    }
  }
  return undefined;
}

/** The text of a content value: a string, or the `text` of each block, whatever its type name. */
function textOf(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((b) => (typeof b === 'string' ? b : isRec(b) && typeof b.text === 'string' ? b.text : ''))
    .filter((t) => t.trim())
    .join('\n\n');
}

function metadata(lineType: string, src: unknown): ParsedLine {
  return { kind: 'metadata', lineType, src };
}

function userLine(content: string, src: unknown, timestamp: string | undefined): ParsedLine {
  if (!content.trim()) {
    return metadata('empty', src);
  }
  if (INTERRUPT_MARKER.test(content.trim())) {
    return interruptNote(content.trim(), src, timestamp);
  }
  return { content, kind: 'user-message', src, ...(timestamp !== undefined && { timestamp }) };
}

function assistantLine(
  blocks: ContentBlock[],
  src: unknown,
  extra: {
    model?: string | undefined;
    timestamp?: string | undefined;
    usage?: TokenUsage | undefined;
  },
): ParsedLine {
  return {
    blocks,
    kind: 'assistant-turn',
    src,
    ...(extra.model !== undefined && { model: extra.model }),
    ...(extra.timestamp !== undefined && { timestamp: extra.timestamp }),
    ...(extra.usage !== undefined && { usage: extra.usage }),
  };
}

/**
 * Claude Code writes one line per content block and repeats the message's whole usage on
 * each. A line gets only what the message's earlier lines did not have, so adding up the
 * lines gives the message once.
 */
function unreportedUsage(
  state: ParserState,
  messageId: unknown,
  usage: TokenUsage,
): TokenUsage | undefined {
  const id = strOf(messageId);
  if (!id) {
    return usage;
  }
  const before = state.claudeUsage.get(id);
  if (!before) {
    state.claudeUsage.set(id, usage);
    return usage;
  }
  const rest = {
    cacheReadTokens: Math.max(0, usage.cacheReadTokens - before.cacheReadTokens),
    inputTokens: Math.max(0, usage.inputTokens - before.inputTokens),
    outputTokens: Math.max(0, usage.outputTokens - before.outputTokens),
  };
  state.claudeUsage.set(id, {
    cacheReadTokens: before.cacheReadTokens + rest.cacheReadTokens,
    inputTokens: before.inputTokens + rest.inputTokens,
    outputTokens: before.outputTokens + rest.outputTokens,
  });
  return Object.values(rest).some((n) => n > 0) ? rest : undefined;
}

function toolUse(state: ParserState, id: unknown, name: unknown, input: unknown): ToolUseBlock {
  const block: ToolUseBlock = {
    id: strOf(id) ?? '',
    input,
    name: strOf(name) ?? 'unknown',
    type: 'tool_use',
  };
  if (block.id) {
    state.toolNames.set(block.id, block.name);
  }
  return block;
}

function resultLine(
  state: ParserState,
  result: { content: unknown; id: unknown; isError: boolean; name?: unknown },
  src: unknown,
  timestamp: string | undefined,
): ParsedLine {
  const id = strOf(result.id) ?? '';
  const toolName = strOf(result.name) ?? state.toolNames.get(id);
  return {
    kind: 'tool-results',
    results: [
      {
        content: result.content,
        tool_use_id: id,
        type: 'tool_result',
        ...(result.isError && { isError: true }),
        ...(toolName !== undefined && { toolName }),
      },
    ],
    src,
    ...(timestamp !== undefined && { timestamp }),
  };
}

// ── Claude Code: `{type: 'user' | 'assistant', message: {role, content}}` ─────

function parseClaude(obj: Rec, message: Rec, type: string, state: ParserState): ParsedLine {
  const timestamp = timeOf(obj.timestamp);

  if (type === 'user') {
    // Harness-injected lines (caveats, expanded slash-command bodies) are not
    // something the person typed — never a prompt.
    if (obj.isMeta === true) {
      return { kind: 'metadata', lineType: 'meta', src: obj };
    }
    const content = message.content;
    if (typeof content === 'string') {
      if (INTERRUPT_MARKER.test(content.trim())) {
        return interruptNote(content.trim(), obj, timestamp);
      }
      return {
        content,
        kind: 'user-message',
        src: obj,
        ...(timestamp !== undefined && { timestamp }),
      };
    }
    if (Array.isArray(content)) {
      const toolResults: ToolResultBlock[] = [];
      const texts: string[] = [];
      for (const b of content as unknown[]) {
        if (!b || typeof b !== 'object') {
          continue;
        }
        const block = b as Record<string, unknown>;
        if (block.type === 'tool_result') {
          const toolUseId = block.tool_use_id as string | undefined;
          const toolName = toolUseId ? state.toolNames.get(toolUseId) : undefined;
          toolResults.push({
            content: block.content,
            tool_use_id: toolUseId ?? '',
            type: 'tool_result' as const,
            ...(block.is_error === true && { isError: true }),
            ...(toolName !== undefined && { toolName }),
          });
        } else if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
          texts.push(block.text);
        }
      }
      if (toolResults.length > 0) {
        return {
          kind: 'tool-results',
          results: toolResults,
          src: obj,
          ...(texts.length > 0 && { note: texts.join('\n\n') }),
          ...(timestamp !== undefined && { timestamp }),
        };
      }
      // A prompt carried as text blocks rather than a bare string is still a
      // prompt — the hook's own importer maps exactly this shape to
      // UserPromptSubmit (apps/hook/src/lib/import-synth.ts).
      if (texts.length > 0) {
        const joined = texts.join('\n\n');
        if (INTERRUPT_MARKER.test(joined.trim())) {
          return interruptNote(joined.trim(), obj, timestamp);
        }
        return {
          content: texts.join('\n\n'),
          kind: 'user-message',
          src: obj,
          ...(timestamp !== undefined && { timestamp }),
        };
      }
    }
  }

  if (type === 'assistant') {
    const rawContent =
      typeof message.content === 'string'
        ? [{ text: message.content, type: 'text' }]
        : message.content;
    const blocks: ContentBlock[] = Array.isArray(rawContent)
      ? rawContent.filter(isRec).map((block) => {
          if (block.type === 'tool_use') {
            const toolUse: ToolUseBlock = {
              id: block.id as string,
              input: block.input,
              name: block.name as string,
              type: 'tool_use',
            };
            if (toolUse.id) {
              state.toolNames.set(toolUse.id, toolUse.name);
            }
            return toolUse;
          }
          return block as ContentBlock;
        })
      : [];

    const rawUsage = message.usage as Record<string, number> | undefined;
    const reported: TokenUsage | undefined = rawUsage
      ? {
          cacheReadTokens: rawUsage.cache_read_input_tokens ?? 0,
          inputTokens: (rawUsage.input_tokens ?? 0) + (rawUsage.cache_creation_input_tokens ?? 0),
          outputTokens: rawUsage.output_tokens ?? 0,
        }
      : undefined;
    const usage = reported && unreportedUsage(state, message.id, reported);

    const model = message.model as string | undefined;
    return {
      blocks,
      kind: 'assistant-turn',
      src: obj,
      ...(model !== undefined && { model }),
      ...(timestamp !== undefined && { timestamp }),
      ...(usage !== undefined && { usage }),
    };
  }

  return { kind: 'metadata', lineType: type, src: obj };
}

// ── Pi and omp: `{type: 'message', message: {role, content}}` ─────────────────

function parsePi(obj: Rec, message: Rec, state: ParserState): ParsedLine {
  const timestamp = timeOf(obj.timestamp, message.timestamp);
  if (message.role === 'user') {
    return userLine(textOf(message.content), obj, timestamp);
  }
  if (message.role === 'toolResult') {
    return resultLine(
      state,
      {
        content: message.content,
        id: message.toolCallId,
        isError: message.isError === true,
        name: message.toolName,
      },
      obj,
      timestamp,
    );
  }
  if (message.role === 'assistant') {
    const content =
      typeof message.content === 'string'
        ? [{ text: message.content, type: 'text' }]
        : Array.isArray(message.content)
          ? message.content.filter(isRec)
          : [];
    const usage = isRec(message.usage) ? message.usage : undefined;
    return assistantLine(
      content.map((b) =>
        b.type === 'toolCall' ? toolUse(state, b.id, b.name, b.arguments) : (b as ContentBlock),
      ),
      obj,
      {
        model: strOf(message.model),
        timestamp,
        usage: usage && {
          cacheReadTokens: numOf(usage.cacheRead),
          inputTokens: numOf(usage.input) + numOf(usage.cacheWrite),
          outputTokens: numOf(usage.output),
        },
      },
    );
  }
  return metadata(strOf(message.role) ?? 'message', obj);
}

// ── Codex rollout: `{type, payload: {type, …}}`, or the flat older records ────

// Codex stores the context it injects as `role: 'user'` messages. They are not prompts.
const CODEX_INJECTED =
  /^\s*(?:<(?:environment_context|user_instructions|permissions|collaboration_mode|skill|turn_aborted|subagent_notification)\b|# AGENTS\.md instructions)/i;

function parseCodexItem(obj: Rec, item: Rec, outer: string, state: ParserState): ParsedLine {
  const type = strOf(item.type) ?? outer;
  const timestamp = timeOf(obj.timestamp, item.timestamp);
  const model = strOf(item.model);
  if (model && (outer === 'turn_context' || outer === 'session_meta')) {
    state.codexModel = model;
  }
  // `event_msg` repeats the messages and calls for the TUI; the `response_item` record is the
  // one kept, or every message would appear twice.
  if (outer === 'event_msg') {
    return metadata(type, obj);
  }
  switch (type) {
    case 'message': {
      const text = textOf(item.content);
      if (item.role === 'user') {
        return CODEX_INJECTED.test(text) ? metadata('meta', obj) : userLine(text, obj, timestamp);
      }
      if (item.role === 'assistant') {
        return text
          ? assistantLine([{ text, type: 'text' }], obj, { model: state.codexModel, timestamp })
          : metadata('empty', obj);
      }
      return metadata(strOf(item.role) ?? type, obj);
    }
    case 'function_call':
    case 'custom_tool_call':
    case 'local_shell_call': {
      const raw = item.arguments ?? item.input ?? item.action;
      return assistantLine(
        [
          toolUse(
            state,
            item.call_id ?? item.id,
            item.name ?? (type === 'local_shell_call' ? 'shell' : undefined),
            jsonOr(raw),
          ),
        ],
        obj,
        { model: state.codexModel, timestamp },
      );
    }
    case 'function_call_output':
    case 'custom_tool_call_output': {
      // The output is a string, often itself JSON: `{output, metadata: {exit_code}}`.
      const out = jsonOr(item.output ?? item.result);
      const wrapped = isRec(out) && (out.output !== undefined || out.content !== undefined);
      const exit = isRec(out) && isRec(out.metadata) ? numOf(out.metadata.exit_code) : 0;
      return resultLine(
        state,
        {
          content: wrapped ? (out.output ?? out.content) : (item.output ?? item.result),
          id: item.call_id ?? item.id,
          isError: exit !== 0 || (isRec(out) && out.success === false),
        },
        obj,
        timestamp,
      );
    }
    default:
      return metadata(type || 'unknown', obj);
  }
}

const CODEX_FLAT_TYPES = new Set([
  'custom_tool_call',
  'custom_tool_call_output',
  'function_call',
  'function_call_output',
  'local_shell_call',
  'message',
]);

/** A JSON object or array carried as a string, parsed; anything else unchanged. */
function jsonOr(v: unknown): unknown {
  if (typeof v !== 'string' || !/^\s*[{[]/.test(v)) {
    return v;
  }
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

// ── Gemini CLI: `{type: 'user' | 'gemini', content, toolCalls}` messages ──────

function parseGemini(obj: Rec, state: ParserState): ParsedLine[] {
  const timestamp = timeOf(obj.timestamp);
  const id = strOf(obj.id);
  const seen = (id && state.gemini.get(id)) || { calls: new Set(), results: new Set(), text: '' };
  if (id) {
    state.gemini.set(id, seen);
  }
  const text = textOf(obj.content);
  const fresh = text !== seen.text;
  seen.text = text;
  if (obj.type === 'user') {
    return [fresh ? userLine(text, obj, timestamp) : metadata('update', obj)];
  }

  const blocks: ContentBlock[] = text.trim() && fresh ? [{ text, type: 'text' }] : [];
  const results: ParsedLine[] = [];
  for (const [i, call] of (Array.isArray(obj.toolCalls) ? obj.toolCalls : []).entries()) {
    if (!isRec(call)) {
      continue;
    }
    const callId = strOf(call.id) ?? `${id ?? ''}#${i}`;
    if (!seen.calls.has(callId)) {
      seen.calls.add(callId);
      blocks.push(toolUse(state, callId, call.name, call.args));
    }
    if (call.result !== undefined && call.result !== null && !seen.results.has(callId)) {
      seen.results.add(callId);
      results.push(
        resultLine(
          state,
          { content: geminiResult(call.result), id: callId, isError: call.status === 'error' },
          obj,
          timeOf(call.timestamp) ?? timestamp,
        ),
      );
    }
  }
  const tokens = isRec(obj.tokens) ? obj.tokens : undefined;
  const cached = numOf(tokens?.cached);
  const turn = assistantLine(blocks, obj, {
    model: strOf(obj.model),
    timestamp,
    usage: tokens && {
      cacheReadTokens: cached,
      // Gemini's input count includes the cached tokens; the other agents' does not.
      inputTokens: Math.max(0, numOf(tokens.input) - cached),
      outputTokens: numOf(tokens.output),
    },
  });
  if (blocks.length > 0) {
    return [turn, ...results];
  }
  return results.length > 0 ? results : [metadata('update', obj)];
}

/** `[{functionResponse: {response: {output}}}]` → its output; other shapes unchanged. */
function geminiResult(result: unknown): unknown {
  if (!Array.isArray(result)) {
    return result;
  }
  const parts = result.map((part) => {
    const fn = isRec(part) && isRec(part.functionResponse) ? part.functionResponse : undefined;
    const response = isRec(fn?.response) ? fn.response : undefined;
    const out = response?.output ?? response?.error;
    return typeof out === 'string' ? out : undefined;
  });
  return parts.every((p) => p !== undefined) ? parts.join('\n') : result;
}

// ── opencode: message records plus separate part records ─────────────────────

const OPENCODE_PART_TYPES = new Set([
  'agent',
  'file',
  'patch',
  'reasoning',
  'snapshot',
  'step-finish',
  'step-start',
  'text',
  'tool',
]);

function parseOpencodeMessage(obj: Rec, state: ParserState): ParsedLine[] {
  const time = isRec(obj.time) ? obj.time : undefined;
  const tokens = isRec(obj.tokens) ? obj.tokens : undefined;
  const cache = isRec(tokens?.cache) ? tokens.cache : undefined;
  const message: OpencodeMessage = {
    model: strOf(obj.modelID),
    role: obj.role === 'user' ? 'user' : 'assistant',
    timestamp: timeOf(time?.created),
    usage: tokens && {
      cacheReadTokens: numOf(cache?.read),
      inputTokens: numOf(tokens.input) + numOf(cache?.write),
      outputTokens: numOf(tokens.output),
    },
  };
  const id = strOf(obj.id);
  if (id) {
    state.opencode.set(id, message);
  }
  state.opencodeLast = message;
  const parts = Array.isArray(obj.parts) ? obj.parts.filter(isRec) : [];
  return [metadata('message', obj), ...parts.flatMap((p) => parseOpencodePart(p, state))];
}

function parseOpencodePart(obj: Rec, state: ParserState): ParsedLine[] {
  // An imported part has no `messageID` (it is a separate database column), but follows its
  // message in time order.
  const id = strOf(obj.messageID);
  const message = id ? state.opencode.get(id) : state.opencodeLast;
  const time = isRec(obj.time) ? obj.time : undefined;
  const timestamp = timeOf(time?.start) ?? message?.timestamp;
  const assistant = (block: ContentBlock): ParsedLine => {
    const usage = message?.usage;
    if (message) {
      message.usage = undefined;
    }
    return assistantLine([block], obj, { model: message?.model, timestamp, usage });
  };
  if (obj.type === 'text' && typeof obj.text === 'string' && obj.text.trim()) {
    if (obj.synthetic === true) {
      return [metadata('meta', obj)];
    }
    return [
      message?.role === 'user'
        ? userLine(obj.text, obj, timestamp)
        : assistant({ text: obj.text, type: 'text' }),
    ];
  }
  if (obj.type === 'tool') {
    const call = isRec(obj.state) ? obj.state : {};
    const callTime = isRec(call.time) ? call.time : undefined;
    const lines = [assistant(toolUse(state, obj.callID, obj.tool, call.input))];
    if (call.status === 'completed' || call.status === 'error') {
      lines.push(
        resultLine(
          state,
          {
            content: call.output ?? call.error,
            id: obj.callID,
            isError: call.status === 'error',
            name: obj.tool,
          },
          obj,
          timeOf(callTime?.end) ?? timestamp,
        ),
      );
    }
    return lines;
  }
  return [metadata(strOf(obj.type) ?? 'part', obj)];
}

// ── Dispatch ──────────────────────────────────────────────────────────────────

/**
 * One parsed record → the lines it stands for (an opencode tool part is both a call and its
 * result). The agent is recognised by the record's shape, not by the session's agent type: the
 * stored object does not carry one, and an unknown shape must degrade to `metadata`.
 */
function parseRecord(value: unknown, state: ParserState): ParsedLine[] {
  if (!isRec(value)) {
    return [metadata('unknown', value)];
  }
  const obj = value;
  const type = strOf(obj.type);
  const message = isRec(obj.message) ? obj.message : undefined;

  if ((type === 'user' || type === 'assistant') && message) {
    return [parseClaude(obj, message, type, state)];
  }
  if (type === 'message' && message) {
    return [parsePi(obj, message, state)];
  }
  if (type && isRec(obj.payload)) {
    return [parseCodexItem(obj, obj.payload, type, state)];
  }
  if (type === 'gemini' || (type === 'user' && obj.content !== undefined)) {
    return parseGemini(obj, state);
  }
  if (type && CODEX_FLAT_TYPES.has(type)) {
    return [parseCodexItem(obj, obj, type, state)];
  }
  if (type && OPENCODE_PART_TYPES.has(type)) {
    return parseOpencodePart(obj, state);
  }
  if (!type && Array.isArray(obj.messages)) {
    const { messages, ...head } = obj;
    return [metadata('session', head), ...messages.flatMap((m) => parseRecord(m, state))];
  }
  if (!type && (obj.role === 'user' || obj.role === 'assistant')) {
    if (obj.content === undefined) {
      return parseOpencodeMessage(obj, state);
    }
    // A bare `{role, content}` record.
    return [parseClaude(obj, obj, obj.role, state)];
  }
  return [metadata(type ?? 'unknown', obj)];
}

/** Longest line that is parsed. A longer one is replaced by a marker; the rest stays readable. */
export const MAX_LINE_CHARS = 16 * 1024 * 1024;
/** Longest pretty-printed document that is held in memory to be parsed whole. */
const MAX_DOCUMENT_CHARS = 64 * 1024 * 1024;

export type TranscriptParser = {
  /** Call once after the last line. */
  end(): ParsedLine[];
  /** Parse one line. Blank lines give nothing; a line that is not JSON gives `unparseable`. */
  line(raw: string): ParsedLine[];
};

/**
 * The one transcript parser: browser viewer, MCP tools, search index and judge all use it, so
 * the same object reads the same way everywhere. It is stateful because several agents split a
 * turn over records (tool names, opencode roles); use a new parser for every transcript, and
 * feed it from the start.
 */
export function createTranscriptParser(): TranscriptParser {
  const state: ParserState = {
    claudeUsage: new Map(),
    codexModel: undefined,
    gemini: new Map(),
    opencode: new Map(),
    opencodeLast: undefined,
    toolNames: new Map(),
  };
  let started = false;
  let documentLines: string[] | null = null;
  let documentChars = 0;

  return {
    end() {
      if (documentLines === null) {
        return [];
      }
      const text = documentLines.join('\n');
      documentLines = null;
      try {
        const doc: unknown = JSON.parse(text);
        return (Array.isArray(doc) ? doc : [doc]).flatMap((r) => parseRecord(r, state));
      } catch {
        return [metadata('unparseable', { raw: text.slice(0, 10_000) })];
      }
    },
    line(raw) {
      if (!raw.trim()) {
        return [];
      }
      // Gemini CLI saves a session as one pretty-printed JSON document, so its first line is a
      // lone bracket and no line parses on its own.
      if (!started) {
        started = true;
        if (/^\s*[{[]\s*$/.test(raw)) {
          documentLines = [];
        }
      }
      if (documentLines !== null) {
        if (documentChars <= MAX_DOCUMENT_CHARS) {
          documentLines.push(raw);
          documentChars += raw.length + 1;
        }
        return [];
      }
      if (raw.length > MAX_LINE_CHARS) {
        return [metadata('oversize', { raw: `[line of more than ${MAX_LINE_CHARS} characters]` })];
      }
      const parsed = parseJsonLine(raw);
      return parsed === undefined
        ? [metadata('unparseable', { raw })]
        : parseRecord(parsed.value, state);
    },
  };
}

/**
 * JSON.parse, tolerating a leading preamble: omp opens a session file with a fixed-width title
 * slot, so the first "line" can be padding followed by the session header (P12-008).
 */
function parseJsonLine(raw: string): { value: unknown } | undefined {
  try {
    return { value: JSON.parse(raw) };
  } catch {
    // fall through to the preamble retry
  }
  const brace = raw.indexOf('{');
  if (brace > 0) {
    try {
      return { value: JSON.parse(raw.slice(brace)) };
    } catch {
      // genuinely malformed
    }
  }
  return undefined;
}

/**
 * Splits decoded chunks into lines. A line past {@link MAX_LINE_CHARS} is cut there, just long
 * enough for the parser to report it as oversize, so one huge line costs bounded memory. Only
 * the new chunk is searched for a newline: searching the whole buffer again for every chunk of
 * a long line is quadratic.
 */
export function createLineSplitter(): { end(): string[]; push(chunk: string): string[] } {
  let pieces: string[] = [];
  let length = 0;
  const add = (piece: string) => {
    if (piece && length <= MAX_LINE_CHARS) {
      const kept = piece.slice(0, MAX_LINE_CHARS + 1 - length);
      pieces.push(kept);
      length += kept.length;
    }
  };
  const take = (): string => {
    const line = pieces.join('');
    pieces = [];
    length = 0;
    return line;
  };
  return {
    end: () => (length > 0 ? [take()] : []),
    push(chunk) {
      const lines: string[] = [];
      let from = 0;
      for (let nl = chunk.indexOf('\n'); nl !== -1; nl = chunk.indexOf('\n', from)) {
        add(chunk.slice(from, nl));
        lines.push(take());
        from = nl + 1;
      }
      add(chunk.slice(from));
      return lines;
    },
  };
}

/**
 * What a person said or the agent answered, as plain text: the part of a line that search
 * indexes and the judge reads. Null for tool traffic, notes and metadata.
 */
export function conversationText(
  line: ParsedLine,
): { role: 'assistant' | 'user'; text: string } | null {
  if (line.kind === 'user-message') {
    return line.content.trim() ? { role: 'user', text: line.content } : null;
  }
  if (line.kind === 'assistant-turn') {
    const text = textOf(line.blocks.filter((b) => b.type === 'text'));
    return text ? { role: 'assistant', text } : null;
  }
  return null;
}

export function computeStats(lines: ParsedLine[]): TranscriptStats {
  let userTurns = 0;
  let assistantTurns = 0;
  let toolCalls = 0;
  let outputTokens = 0;
  const modelsSet = new Set<string>();
  let firstTimestamp: string | undefined;
  let lastTimestamp: string | undefined;

  for (const line of lines) {
    const ts = 'timestamp' in line ? line.timestamp : undefined;
    if (ts) {
      if (!firstTimestamp) {
        firstTimestamp = ts;
      }
      lastTimestamp = ts;
    }
    if (line.kind === 'user-message') {
      userTurns++;
    } else if (line.kind === 'assistant-turn') {
      assistantTurns++;
      if (line.usage) {
        outputTokens += line.usage.outputTokens;
      }
      if (line.model) {
        modelsSet.add(line.model);
      }
      toolCalls += line.blocks.filter((b) => b.type === 'tool_use').length;
    }
  }

  return {
    assistantTurns,
    models: [...modelsSet],
    ...(firstTimestamp !== undefined && { firstTimestamp }),
    ...(lastTimestamp !== undefined && { lastTimestamp }),
    outputTokens,
    toolCalls,
    userTurns,
  };
}
