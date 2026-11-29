import { searchOwnTranscriptHits } from '@ai-agents-observability/queries/search-queries';
import { meSearchTranscripts } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { finiteOrNull, text } from './shared';

/** Full-text search over the caller's own transcripts; the scoping is in the query's SQL. */
export const meSearchTranscriptsTool = defineTool(meSearchTranscripts, async (ctx, input) => {
  const hits = await searchOwnTranscriptHits(ctx.principal.userId, input.query, input.limit);
  return {
    items: hits.map((h) => ({
      excerpt: text(h.excerpt),
      score: finiteOrNull(h.score) ?? 0,
      session_id: h.sessionId,
      turn_index: h.messageIdx,
    })),
    truncated: false,
  };
});
