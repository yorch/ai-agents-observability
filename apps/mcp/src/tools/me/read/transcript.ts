import { getSession } from '@ai-agents-observability/queries/sessions-queries';
import { meGetSessionTranscript } from '@ai-agents-observability/schemas';
import { readPage } from '../../org/transcripts';
import { defineTool, McpToolError } from '../../registry';
import { offsetOf } from './shared';

/**
 * One page of the caller's own transcript, parsed to turns.
 *
 * Owner only: `getSession` is scoped by user id, so another user's session is `not_found`, the
 * same answer as a missing one. The stored object was redacted before it was written. The page
 * is bounded by `max_bytes` (the pipeline reserves that many bytes from the transcript rate
 * class and refunds the unused part), and every turn's text leaves as untrusted.
 *
 * No audit row: the catalogue marks this tool `audit: none`. Reading your own transcript is not
 * a view by someone else, and the web's own-transcript route writes none either.
 */
export const meGetSessionTranscriptTool = defineTool(meGetSessionTranscript, async (ctx, input) => {
  const session = await getSession(ctx.principal.userId, input.session_id);
  if (!session) {
    throw new McpToolError(
      'not_found',
      'Session not found. Use a session_id from me_list_sessions.',
    );
  }
  if (!session.transcriptS3Key) {
    throw new McpToolError(
      'not_found',
      'No transcript is stored for this session. me_get_session still has its details.',
    );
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
      throw new McpToolError(
        'not_found',
        'No transcript is stored for this session. me_get_session still has its details.',
      );
    }
    ctx.logger.error({ tool: ctx.tool }, 'mcp.transcript_open_failed');
    throw new McpToolError('internal', 'The transcript could not be read. Try again in a minute.');
  }

  const { next, page } = await readPage(stream, {
    maxBytes: input.max_bytes,
    signal: ctx.signal,
    startIndex,
  });
  return {
    ...page,
    next_cursor: next === null ? null : await ctx.cursor.encode({ offset: next }),
    session_id: session.sessionId,
  };
});
