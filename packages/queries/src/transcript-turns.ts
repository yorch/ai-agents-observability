import {
  type ContentBlock,
  createLineSplitter,
  createTranscriptParser,
  type ParsedLine,
  type ToolResultBlock,
} from './transcript-parser';

// Turns a decompressed NDJSON transcript stream into plain-text turns, one page at a time, using
// the same line parser as the browser viewer. Pure: no database, no S3 client. The caller opens
// the stream (`streamTranscript` in ./s3) and decides who may read it.

export type TranscriptTurnRole = 'user' | 'assistant' | 'tool' | 'system';

export type TranscriptTurn = {
  at: string | null;
  /**
   * Ordinal of the parsed line, 0-based, not counting lines that are not JSON (see `createNumbering`).
   * The transcript search index uses the same numbering for `message_idx`, so a search hit's
   * index names the turn it came from.
   */
  index: number;
  role: TranscriptTurnRole;
  text: string;
};

export type TranscriptTurnsPage = {
  /** Sum of the UTF-8 byte lengths of the returned turn texts. */
  bytes: number;
  /** Where the next page starts, or null when the transcript ends on this page. */
  nextIndex: number | null;
  /** True when a turn's text was cut to fit the page, or the scan limit ended the read. */
  truncated: boolean;
  turns: TranscriptTurn[];
};

/** Bytes of envelope one turn costs in the serialised result, beyond its text. */
export const TURN_ENVELOPE_BYTES = 160;
/** Bytes of the page's own envelope (session id, counters, cursor). */
export const PAGE_ENVELOPE_BYTES = 768;
/** The most decompressed bytes one call reads, so a cursor deep into a huge file stays bounded. */
export const MAX_SCAN_BYTES = 64 * 1024 * 1024;
const TOOL_INPUT_CHARS = 2000;
const TRUNCATION_SUFFIX = '…[truncated]';

const encoder = new TextEncoder();

function utf8Len(s: string): number {
  return encoder.encode(s).length;
}

/** Bytes a string occupies once JSON-encoded (escapes included), without the quotes. */
function jsonLen(s: string): number {
  return utf8Len(JSON.stringify(s)) - 2;
}

function stringifyContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (Array.isArray(content)) {
    return content
      .map((b) => {
        if (b && typeof b === 'object' && typeof (b as { text?: unknown }).text === 'string') {
          return (b as { text: string }).text;
        }
        return typeof b === 'string' ? b : JSON.stringify(b);
      })
      .join('\n');
  }
  return content === undefined || content === null ? '' : JSON.stringify(content);
}

function clip(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}${TRUNCATION_SUFFIX}` : s;
}

function blockText(block: ContentBlock): string {
  if (block.type === 'text' && typeof block.text === 'string') {
    return block.text;
  }
  if (block.type === 'tool_use') {
    const name = String(block.name ?? '');
    return `[tool_use ${name}] ${clip(stringifyContent(block.input), TOOL_INPUT_CHARS)}`;
  }
  return '';
}

function resultText(r: ToolResultBlock): string {
  const label = r.toolName
    ? `[tool_result ${r.toolName}${r.isError ? ' error' : ''}]`
    : '[tool_result]';
  return `${label} ${stringifyContent(r.content)}`;
}

/** Give each parsed line its index. Lines that are not JSON do not get one. */
export function createNumbering(): (line: ParsedLine) => number | null {
  let next = 0;
  return (line) => (line.kind === 'metadata' && line.lineType === 'unparseable' ? null : next++);
}

/** The turn a parsed line stands for, or null for lines that are not conversation (metadata). */
export function turnOfLine(line: ParsedLine, index: number): TranscriptTurn | null {
  const at = 'timestamp' in line && typeof line.timestamp === 'string' ? line.timestamp : null;
  switch (line.kind) {
    case 'user-message':
      return line.content.trim() ? { at, index, role: 'user', text: line.content } : null;
    case 'tool-results': {
      const parts = line.results.map(resultText);
      if (parts.length === 0) {
        // An interruption note: not a prompt and not a tool result.
        return line.note?.trim() ? { at, index, role: 'system', text: line.note } : null;
      }
      if (line.note?.trim()) {
        parts.push(line.note);
      }
      return { at, index, role: 'tool', text: parts.join('\n\n') };
    }
    case 'assistant-turn': {
      const text = line.blocks.map(blockText).filter(Boolean).join('\n\n');
      return text.trim() ? { at, index, role: 'assistant', text } : null;
    }
    case 'metadata':
      return line.lineType === 'oversize'
        ? { at, index, role: 'system', text: '[A line too large to display was left out.]' }
        : null;
  }
}

/** Shorten `text` until its JSON-encoded size is at most `maxBytes` (marker included). */
function fitText(text: string, maxBytes: number): string {
  if (jsonLen(text) <= maxBytes) {
    return text;
  }
  const room = Math.max(0, maxBytes - jsonLen(TRUNCATION_SUFFIX));
  let end = Math.min(text.length, room);
  let cut = text.slice(0, end).toWellFormed();
  while (end > 0 && jsonLen(cut) > room) {
    end = Math.floor(end * 0.9);
    cut = text.slice(0, end).toWellFormed();
  }
  return `${cut}${TRUNCATION_SUFFIX}`;
}

/**
 * Read one page of turns.
 *
 * `startIndex` is the first turn index to return (0 for the first page). Lines before it are
 * parsed but not kept, because tool names are learned from earlier assistant lines. The page
 * holds turns until adding the next would exceed `maxBytes`; the first turn of a page is cut to
 * fit rather than refused, so a cursor always advances. The stream is cancelled once the page
 * is full.
 */
export async function readTranscriptTurnsPage(
  stream: ReadableStream<Uint8Array>,
  opts: { maxBytes: number; signal?: AbortSignal | undefined; startIndex: number },
): Promise<TranscriptTurnsPage> {
  const budget = Math.max(TURN_ENVELOPE_BYTES + 64, opts.maxBytes - PAGE_ENVELOPE_BYTES);
  const parser = createTranscriptParser();
  const splitter = createLineSplitter();
  const number = createNumbering();
  const decoder = new TextDecoder('utf-8');
  const reader = stream.getReader();
  const turns: TranscriptTurn[] = [];
  let used = 0;
  let textBytes = 0;
  let truncated = false;
  let nextIndex: number | null = null;
  let scanned = 0;
  let done = false;

  /** Returns true when the page is full (and `nextIndex` is set). */
  const take = (parsed: ParsedLine): boolean => {
    const index = number(parsed);
    if (index === null || index < opts.startIndex) {
      return false;
    }
    const turn = turnOfLine(parsed, index);
    if (!turn) {
      return false;
    }
    const room = budget - used - TURN_ENVELOPE_BYTES;
    if (turns.length > 0 && jsonLen(turn.text) > room) {
      nextIndex = index;
      return true;
    }
    const text = fitText(turn.text, Math.max(0, room));
    if (text !== turn.text) {
      truncated = true;
    }
    turns.push({ ...turn, text });
    used += TURN_ENVELOPE_BYTES + jsonLen(text);
    textBytes += utf8Len(text);
    return false;
  };

  try {
    while (!done) {
      opts.signal?.throwIfAborted();
      const chunk = await reader.read();
      let lines: string[];
      if (chunk.done) {
        done = true;
        lines = [...splitter.push(decoder.decode()), ...splitter.end()];
      } else {
        scanned += chunk.value.length;
        lines = splitter.push(decoder.decode(chunk.value, { stream: true }));
      }
      if (lines.some((line) => parser.line(line).some(take))) {
        break;
      }
      if (done && parser.end().some(take)) {
        break;
      }
      if (!done && scanned > MAX_SCAN_BYTES) {
        truncated = true;
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  // A page that filled exactly at the end of the stream has nothing after it: `nextIndex` is only
  // set when a further turn was seen.
  return { bytes: textBytes, nextIndex, truncated, turns };
}
