import { readTranscriptTurnsPage } from '@ai-agents-observability/queries/transcript-turns';
import { asUntrusted, type TranscriptPage } from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { invalidCursor, McpToolError } from '../registry';

/**
 * Paged, byte-capped transcript reads from S3 (docs/mcp/DESIGN.md 4.1). Shared by the own,
 * team and org transcript tools; the parser is the one the browser viewer uses
 * (packages/queries transcript-parser), so an `index` here is the `turn_index` of a search hit.
 *
 * The object is zstd-compressed NDJSON, so it cannot be seeked: a later page re-streams
 * from the start and parses up to the cursor's turn index (bound to user, tool and arguments
 * by `ctx.cursor`). Transcripts are redacted before they reach S3; nothing here adds content.
 */

type TranscriptCursor = { index: number };
type Page = z.infer<typeof TranscriptPage>;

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

/** One page of turns, starting at turn `startIndex` and fitted to the wire size. */
export async function readPage(
  stream: ReadableStream<Uint8Array>,
  opts: { maxBytes: number; signal: AbortSignal; startIndex: number },
): Promise<{ next: number | null; page: Pick<Page, 'bytes' | 'truncated' | 'turns'> }> {
  const page = await readTranscriptTurnsPage(stream, opts);
  // The query reader sizes by its own envelope; re-fit to the wire size so the output cap
  // never has to trim (and lose the cursor). The cursor resumes at the first dropped turn.
  const { kept, resumeAt } = fitTurnsToWire(
    page.turns.map((t) => ({ ...t, text: asUntrusted(t.text) })),
    opts.maxBytes,
  );
  const next = resumeAt ?? page.nextIndex;
  return {
    next,
    page: { bytes: page.bytes, truncated: page.truncated || next !== null, turns: kept },
  };
}

/** Run a page read and fill `next_cursor` through the bound cursor codec. */
export async function transcriptPage(
  ctx: {
    cursor: { decode<X>(t: string): Promise<X>; encode(p: unknown): Promise<string> };
    /** Opens the object as decompressed NDJSON. */
    openTranscript: (key: string) => Promise<ReadableStream<Uint8Array>>;
  },
  input: {
    cursor: string | undefined;
    key: string;
    maxBytes: number;
    sessionId: string;
    signal: AbortSignal;
  },
): Promise<Page> {
  let startIndex = 0;
  if (input.cursor) {
    const decoded = await ctx.cursor.decode<TranscriptCursor>(input.cursor).catch(() => null);
    if (!decoded || !Number.isSafeInteger(decoded.index) || decoded.index < 0) {
      throw invalidCursor();
    }
    startIndex = decoded.index;
  }
  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await ctx.openTranscript(input.key);
  } catch {
    throw new McpToolError(
      'not_found',
      'No transcript is stored for this session. The session detail is still available.',
    );
  }
  const { maxBytes, signal } = input;
  const { next, page } = await readPage(stream, { maxBytes, signal, startIndex });
  return {
    ...page,
    next_cursor: next === null ? null : await ctx.cursor.encode({ index: next }),
    session_id: input.sessionId,
  };
}
