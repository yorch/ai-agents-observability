import { personLabel } from '@ai-agents-observability/access';
import { listOwnAuditLog } from '@ai-agents-observability/queries/me-read-queries';
import { meGetAuditLog, resolveAuditUserRefs } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { offsetOf, text, textOrNull } from './shared';

/**
 * Who viewed your data: the same rows as `/me/settings/audit`, plus the MCP client that made the call. A system-written row (no recorded actor)
 * is returned with `actor: null`, as the web page shows it.
 */
export const meGetAuditLogTool = defineTool(meGetAuditLog, async (ctx, input) => {
  const offset = await offsetOf(ctx, input.cursor);
  const { people, rows, total } = await listOwnAuditLog(ctx.principal.userId, {
    limit: input.limit,
    offset,
  });
  const nameOf = (id: string) => {
    const person = people.get(id);
    return person ? personLabel(person) : 'a deleted account';
  };
  return {
    items: rows.map((r) => ({
      action: r.action,
      actor:
        r.actorUserId === null
          ? null
          : { display_name: text(personLabel(r.actor ?? {})), user_id: r.actorUserId },
      at: r.ts.toISOString(),
      id: r.id,
      justification: textOrNull(r.justification && resolveAuditUserRefs(r.justification, nameOf)),
      target_session_id: r.targetSessionId,
      via: r.via === null ? null : text(r.via),
    })),
    next_cursor:
      offset + rows.length < total
        ? await ctx.cursor.encode({ offset: offset + rows.length })
        : null,
    truncated: false,
  };
});
