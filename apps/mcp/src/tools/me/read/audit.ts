import { listOwnAuditLog } from '@ai-agents-observability/queries/me-read-queries';
import { meGetAuditLog } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { offsetOf, text, textOrNull } from './shared';

/**
 * Who viewed your data: audit rows where the caller is the subject, as `/me/settings/audit`
 * shows them, plus the MCP client that made the call. A system-written row (no recorded actor)
 * is returned with `actor: null`, as the web page shows it.
 */
export const meGetAuditLogTool = defineTool(meGetAuditLog, async (ctx, input) => {
  const offset = await offsetOf(ctx, input.cursor);
  const { hasMore, rows } = await listOwnAuditLog(ctx.principal.userId, offset, input.limit);
  return {
    items: rows.map((r) => ({
      action: r.action,
      actor:
        r.actorUserId === null
          ? null
          : { display_name: textOrNull(r.actorDisplayName), user_id: r.actorUserId },
      at: r.ts.toISOString(),
      id: r.id,
      justification: textOrNull(r.justification),
      target_session_id: r.targetSessionId,
      via: r.via === null ? null : text(r.via),
    })),
    next_cursor: hasMore ? await ctx.cursor.encode({ offset: offset + rows.length }) : null,
    truncated: false,
  };
});
