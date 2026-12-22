import { requestAccountDeletion } from '@ai-agents-observability/actions';
import { meRequestAccountDeletion } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';
import { ut } from './shared';

async function pendingRequests(ctx: ToolCtx): Promise<number> {
  return ctx.db.deletionRequest.count({
    where: { processedAt: null, userId: ctx.principal.userId },
  });
}

const queued = () =>
  new McpToolError('conflict', 'An account deletion is already queued. Nothing more to do.');

export const requestDeletionTool = defineTool(
  meRequestAccountDeletion,
  async (ctx, input) => {
    if ((await pendingRequests(ctx)) > 0) {
      throw queued();
    }
    unwrapAction(await requestAccountDeletion(ctx.actionCtx(), { reason: input.reason ?? null }));
    return {
      audit_log_id: ctx.auditLogId(),
      result: { queued_at: ctx.now().toISOString() },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx) {
      return hashBeforeImage({ pending: await pendingRequests(ctx) });
    },
    async preview(ctx, input) {
      const pending = await pendingRequests(ctx);
      if (pending > 0) {
        throw queued();
      }
      return {
        beforeHash: await hashBeforeImage({ pending }),
        diff: [
          { after: true, before: false, field: 'deletion_queued' },
          { after: ut(input.reason ?? null), before: null, field: 'reason' },
        ],
        targets: [ctx.principal.userId],
        will_change:
          'Queue erasure of your account data. This is irreversible once the erasure job runs.',
      };
    },
  },
);
