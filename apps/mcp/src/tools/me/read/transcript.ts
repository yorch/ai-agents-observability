import { getSession } from '@ai-agents-observability/queries/sessions-queries';
import { readTranscriptTurnsPage } from '@ai-agents-observability/queries/transcript-turns';
import { meGetSessionTranscript } from '@ai-agents-observability/schemas';
import { fitTurnsToWire } from '../../org/transcripts';
import { defineTool, McpToolError } from '../../registry';
import { offsetOf, text } from './shared';

/**
 * One page of the caller's own transcript, parsed to turns.
 *
 * Owner only: `getSession` is scoped by user id, so another user's session is `not_found`, the
 * same answer as a missing one. The stored object was redacted before it was written. The page
 * is bounded by `max_bytes` (the pipeline reserves that many bytes from the transcript rate
 * class and refunds the unused part), and every turn's text leaves through `text()`.
 *
 * No audit row: the catalogue marks this tool `audit: none`. Reading your own transcript is not
 * a view by someone else, and the web's own-transcript route writes none either.
 */
export const meGetSessionTranscriptTool = defineTool(meGetSessionTranscript, async (ctx, input) => {
  const session = await getSession(ctx.principal.userId, input.session_id);
  if (!session) {
    throw new McpToolError('not_found', 'Not found.');
  }
  if (!session.transcriptS3Key) {
    throw new McpToolError('not_found', 'No transcript is stored for this session.');
  }
  const startIndex = await offsetOf(ctx, input.cursor);

  let stream: ReadableStream<Uint8Array>;
  try {
    stream = await ctx.openTranscript(session.transcriptS3Key);
  } catch (err) {
    if (err instanceof McpToolError) {
      throw err;
    }
    const name = (err as { name?: unknown } | null)?.name;
    if (name === 'NoSuchKey' || name === 'NotFound') {
      throw new McpToolError('not_found', 'No transcript is stored for this session.');
    }
    ctx.logger.error({ tool: ctx.tool }, 'mcp.transcript_open_failed');
    throw new McpToolError('internal', 'The transcript could not be read.');
  }

  const page = await readTranscriptTurnsPage(stream, { maxBytes: input.max_bytes, startIndex });
  // The query reader sizes by raw bytes; re-fit to the escaped wire size so the output cap
  // never has to trim (and lose the cursor). The cursor resumes at the first dropped turn.
  const wrapped = page.turns.map((t) => ({
    at: t.at,
    index: t.index,
    role: t.role,
    text: text(t.text),
  }));
  const { kept, resumeAt } = fitTurnsToWire(wrapped, input.max_bytes);
  const next = resumeAt ?? page.nextIndex;
  return {
    bytes: page.bytes,
    next_cursor: next === null ? null : await ctx.cursor.encode({ offset: next }),
    session_id: session.sessionId,
    truncated: page.truncated || resumeAt !== null,
    turns: kept,
  };
});
