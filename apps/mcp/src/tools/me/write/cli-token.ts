import { revokeHookToken } from '@ai-agents-observability/actions';
import { meRevokeCliToken } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';
import { requireUuid, ut } from './shared';

async function ownToken(ctx: ToolCtx, tokenId: string) {
  requireUuid(tokenId, 'token_id');
  const row = await ctx.db.authToken.findFirst({
    select: { createdAt: true, revokedAt: true },
    where: { id: tokenId, kind: 'HOOK', userId: ctx.principal.userId },
  });
  if (!row) {
    throw new McpToolError('not_found', 'Token not found. Use a token_id from me_list_cli_tokens.');
  }
  return row;
}

const image = (row: { revokedAt: Date | null }) =>
  hashBeforeImage({ revokedAt: row.revokedAt?.toISOString() ?? null });

export const revokeCliTokenTool = defineTool(
  meRevokeCliToken,
  async (ctx, input) => {
    await ownToken(ctx, input.token_id);
    unwrapAction(await revokeHookToken(ctx.actionCtx(), { tokenId: input.token_id }));
    return {
      audit_log_id: ctx.auditLogId(),
      result: { target_id: input.token_id },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx, input) {
      return image(await ownToken(ctx, input.token_id));
    },
    async preview(ctx, input) {
      const row = await ownToken(ctx, input.token_id);
      if (row.revokedAt) {
        throw new McpToolError('conflict', 'Token already revoked. Nothing more to do.');
      }
      return {
        beforeHash: await image(row),
        diff: [
          {
            after: ut(row.createdAt.toISOString()),
            before: ut(row.createdAt.toISOString()),
            field: 'token_created_at',
          },
          { after: true, before: false, field: 'revoked' },
        ],
        targets: [input.token_id],
        will_change:
          'Revoke this CLI token. The CLI stops sending telemetry until it is re-authenticated in the browser.',
      };
    },
  },
);
