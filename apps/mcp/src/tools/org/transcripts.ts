import { getS3Client, streamTranscript } from '@ai-agents-observability/queries/s3';
import { asUntrusted, type TranscriptPage } from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { loadConfig } from '../../config';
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

export type TranscriptSource = {
  open(key: string, signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
};

let source: TranscriptSource | null = null;

/** Boot or test wiring. Without it the source is built lazily from `loadConfig()`. */
export function configureTranscriptSource(next: TranscriptSource | null): void {
  source = next;
}

function defaultSource(): TranscriptSource {
  const config = loadConfig();
  const s3 = getS3Client({
    s3AccessKeyId: config.s3_access_key_id,
    s3Bucket: config.s3_bucket,
    s3Endpoint: config.s3_endpoint,
    s3Region: config.s3_region,
    s3SecretAccessKey: config.s3_secret_access_key,
  });
  return {
    open: (key) => streamTranscript(s3, { s3Bucket: config.s3_bucket }, key),
  };
}

export type TranscriptCursor = { index: number; offset: number };
type Turn = z.infer<typeof TranscriptPage>['turns'][number];
type Role = Turn['role'];

const MAX_LINE_BYTES = 1024 * 1024;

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
  sessionId: string;
  signal: AbortSignal;
};

export type TranscriptPageResult = {
  next: TranscriptCursor | null;
  page: z.infer<typeof TranscriptPage>;
};

export async function readTranscriptPage(input: ReadPageInput): Promise<TranscriptPageResult> {
  const src = source ?? defaultSource();
  const start = input.cursor ?? { index: 0, offset: 0 };
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await src.open(input.key, input.signal);
  } catch {
    throw new McpToolError('not_found', 'The transcript is not available.');
  }
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: false });
  const encoder = new TextEncoder();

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
    let size = encoder.encode(body).length;
    if (turns.length > 0 && used + size > input.maxBytes) {
      more = true;
      return false;
    }
    if (size > input.maxBytes) {
      // A single oversized turn: keep the part that fits, flag the page.
      body = decoder.decode(encoder.encode(body).slice(0, input.maxBytes)).replace(/�+$/, '');
      size = encoder.encode(body).length;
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
  ctx: { cursor: { decode<X>(t: string): Promise<X>; encode(p: unknown): Promise<string> } },
  input: Omit<ReadPageInput, 'cursor'> & { cursor: string | undefined },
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
  const { next, page } = await readTranscriptPage({ ...input, cursor: start });
  return { ...page, next_cursor: next ? await ctx.cursor.encode(next) : null };
}
