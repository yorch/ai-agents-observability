import { asUntrusted, type TranscriptPage } from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { McpToolError } from '../registry';

/**
 * Paged, byte-capped transcript reads from S3 (docs/mcp/DESIGN.md 4.1). Shared by the
 * team and org transcript tools.
 *
 * The object is zstd-compressed NDJSON, so it cannot be seeked: a later page re-streams
 * from the start and discards bytes up to the cursor offset. The cursor is a byte offset
 * on a line boundary (bound to user, tool and arguments by `ctx.cursor`), so pages never
 * split or repeat a line. Transcripts are redacted before they reach S3; nothing here
 * adds content.
 */

export type TranscriptCursor = { index: number; offset: number };
type Turn = z.infer<typeof TranscriptPage>['turns'][number];
type Role = Turn['role'];

const MAX_LINE_BYTES = 1024 * 1024;

const wireEncoder = new TextEncoder();

/** Fixed envelope of a page (preface, boundary, ids, cursor, flags) kept out of the turn budget. */
export const PAGE_ENVELOPE_BYTES = 4096;
/** Per-turn JSON framing around the text (`at`, `index`, `role`, the untrusted wrapper). */
const TURN_FRAME_BYTES = 128;

/**
 * What a turn's text costs ON THE WIRE (review F8): the JSON-escaped form, which is what
 * both `structuredContent` and the fenced text carry. A quote or backslash costs 2 bytes
 * and a control character 6, so a raw byte count under-measures escape-heavy text by up to
 * 6x and the output cap would have to trim (and lose the cursor).
 */
export function turnWireBytes(body: string): number {
  return wireEncoder.encode(JSON.stringify(body)).length + TURN_FRAME_BYTES;
}

/** The turn budget for a page whose per-copy cap is `maxBytes`. */
export function turnBudget(maxBytes: number): number {
  return Math.max(512, maxBytes - PAGE_ENVELOPE_BYTES);
}

/**
 * Keep the longest prefix of `turns` whose wire size fits `maxBytes`. Returns the kept
 * turns and the `index` of the first dropped turn (null when nothing was dropped), so a
 * caller can mint a cursor that resumes exactly at the cut.
 */
export function fitTurnsToWire<T extends { index: number; text: { value: string } }>(
  turns: readonly T[],
  maxBytes: number,
): { kept: T[]; resumeAt: number | null } {
  const budget = turnBudget(maxBytes);
  let used = 0;
  const kept: T[] = [];
  for (const t of turns) {
    const cost = turnWireBytes(t.text.value);
    if (kept.length > 0 && used + cost > budget) {
      return { kept, resumeAt: t.index };
    }
    used += cost;
    kept.push(t);
  }
  return { kept, resumeAt: null };
}

function textOfContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      continue;
    }
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push(b.text);
    } else if (b.type === 'tool_use') {
      parts.push(`[tool_use ${String(b.name ?? '')}] ${JSON.stringify(b.input ?? null)}`);
    } else if (b.type === 'tool_result') {
      const inner = typeof b.content === 'string' ? b.content : textOfContent(b.content);
      parts.push(`[tool_result] ${inner}`);
    }
  }
  return parts.join('\n');
}

/** One NDJSON line as a turn; unparseable lines are kept verbatim as `system` text. */
export function turnOfLine(line: string, index: number): Omit<Turn, 'text'> & { text: string } {
  let obj: Record<string, unknown> | null = null;
  try {
    const parsed = JSON.parse(line);
    obj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    obj = null;
  }
  if (!obj) {
    return { at: null, index, role: 'system', text: line };
  }
  const message = (obj.message ?? null) as Record<string, unknown> | null;
  const type = typeof obj.type === 'string' ? obj.type : '';
  const content = message ? message.content : obj.content;
  let role: Role = 'system';
  if (type === 'assistant' || message?.role === 'assistant') {
    role = 'assistant';
  } else if (type === 'user' || message?.role === 'user') {
    const blocks = Array.isArray(content) ? content : [];
    role = blocks.some((b) => (b as { type?: string } | null)?.type === 'tool_result')
      ? 'tool'
      : 'user';
  }
  const text = textOfContent(content) || JSON.stringify(obj);
  const ts = typeof obj.timestamp === 'string' ? new Date(obj.timestamp) : null;
  return {
    at: ts && !Number.isNaN(ts.getTime()) ? ts.toISOString() : null,
    index,
    role,
    text,
  };
}

export type ReadPageInput = {
  cursor: TranscriptCursor | null;
  key: string;
  maxBytes: number;
  /** Opens the object as decompressed NDJSON (`ctx.openTranscript`). */
  open: (key: string) => Promise<ReadableStream<Uint8Array>>;
  sessionId: string;
  signal: AbortSignal;
};

export type TranscriptPageResult = {
  next: TranscriptCursor | null;
  page: z.infer<typeof TranscriptPage>;
};

export async function readTranscriptPage(input: ReadPageInput): Promise<TranscriptPageResult> {
  const start = input.cursor ?? { index: 0, offset: 0 };
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await input.open(input.key);
  } catch {
    throw new McpToolError('not_found', 'The transcript is not available.');
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();

  const budget = turnBudget(input.maxBytes);
  const turns: Turn[] = [];
  let used = 0;
  let consumed = 0; // bytes of the decompressed stream seen so far
  let index = start.index;
  let nextOffset = start.offset;
  let pending: Uint8Array = new Uint8Array(0);
  let truncated = false;
  let more = false;
  let done = false;

  const concat = (a: Uint8Array, b: Uint8Array) => {
    const out = new Uint8Array(a.length + b.length);
    out.set(a);
    out.set(b, a.length);
    return out;
  };

  // Handle one complete line that begins at stream offset `lineStart`.
  const handleLine = (bytes: Uint8Array, lineStart: number, lineEnd: number): boolean => {
    if (lineStart < start.offset) {
      return true; // before the cursor: skip
    }
    const text = decoder.decode(bytes).replace(/\r$/, '');
    if (text.trim() === '') {
      nextOffset = lineEnd;
      return true;
    }
    const turn = turnOfLine(text, index);
    let body = turn.text;
    let size = turnWireBytes(body);
    if (turns.length > 0 && used + size > budget) {
      more = true;
      return false;
    }
    if (size > budget) {
      // A single oversized turn: keep the part that fits on the wire, flag the page.
      let keep = Math.max(1, Math.floor(budget / 6));
      body = decoder.decode(encoder.encode(body).slice(0, keep)).replace(/�+$/, '');
      while (turnWireBytes(body) > budget && keep > 1) {
        keep = Math.floor(keep / 2);
        body = decoder.decode(encoder.encode(body).slice(0, keep)).replace(/�+$/, '');
      }
      size = turnWireBytes(body);
      truncated = true;
    }
    turns.push({ ...turn, text: asUntrusted(body) });
    used += size;
    index += 1;
    nextOffset = lineEnd;
    return true;
  };

  try {
    outer: while (!done) {
      if (input.signal.aborted) {
        throw new McpToolError('internal', 'The request was cancelled.');
      }
      const { done: finished, value } = await reader.read();
      if (finished) {
        done = true;
      } else if (value) {
        pending = concat(pending, value);
      }
      let nl = pending.indexOf(0x0a);
      while (nl !== -1) {
        const lineStart = consumed;
        const line = pending.subarray(0, nl);
        consumed += nl + 1;
        pending = pending.subarray(nl + 1);
        if (!handleLine(line, lineStart, consumed)) {
          break outer;
        }
        nl = pending.indexOf(0x0a);
      }
      if (pending.length > MAX_LINE_BYTES) {
        throw new McpToolError('internal', 'The transcript contains an oversized line.');
      }
    }
    if (done && pending.length > 0) {
      const lineStart = consumed;
      consumed += pending.length;
      if (!handleLine(pending, lineStart, consumed)) {
        more = true;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }

  return {
    next: more ? { index, offset: nextOffset } : null,
    page: {
      bytes: used,
      next_cursor: null,
      session_id: input.sessionId,
      truncated: truncated || more,
      turns,
    },
  };
}

/** Run a page read and fill `next_cursor` through the bound cursor codec. */
export async function transcriptPage(
  ctx: {
    cursor: { decode<X>(t: string): Promise<X>; encode(p: unknown): Promise<string> };
    openTranscript: ReadPageInput['open'];
  },
  input: Omit<ReadPageInput, 'cursor' | 'open'> & { cursor: string | undefined },
): Promise<z.infer<typeof TranscriptPage>> {
  let start: TranscriptCursor | null = null;
  if (input.cursor) {
    try {
      start = await ctx.cursor.decode<TranscriptCursor>(input.cursor);
    } catch {
      throw new McpToolError('invalid_input', 'The cursor is invalid or expired.');
    }
    if (
      !start ||
      !Number.isSafeInteger(start.offset) ||
      start.offset < 0 ||
      !Number.isSafeInteger(start.index) ||
      start.index < 0
    ) {
      throw new McpToolError('invalid_input', 'The cursor is invalid or expired.');
    }
  }
  const { next, page } = await readTranscriptPage({
    ...input,
    cursor: start,
    open: ctx.openTranscript,
  });
  return { ...page, next_cursor: next ? await ctx.cursor.encode(next) : null };
}
