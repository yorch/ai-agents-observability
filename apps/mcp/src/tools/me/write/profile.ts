import {
  countMcpProfileChanges,
  PROFILE_CHANGES_PER_DAY,
  updateProfile,
} from '@ai-agents-observability/actions';
import { meUpdateProfile } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import {
  asUntrusted,
  defineTool,
  hashBeforeImage,
  McpToolError,
  unwrapAction,
} from '../../registry';
import { ut } from './shared';

async function currentName(ctx: ToolCtx): Promise<string | null> {
  const row = await ctx.db.user.findUnique({
    select: { displayName: true },
    where: { id: ctx.principal.userId },
  });
  return row?.displayName ?? null;
}

const limited = () =>
  new McpToolError(
    'rate_limited',
    'You can change your display name at most 5 times per day. Try again tomorrow, or use the web app.',
  );

const unchanged = () =>
  new McpToolError(
    'conflict',
    'Your display name would not change: it already has this value. Nothing to do.',
  );

export const updateProfileTool = defineTool(
  meUpdateProfile,
  async (ctx, input) => {
    // The 5-per-day limit is enforced inside updateProfile, in this same transaction, after
    // the actor-row lock, from the durable PROFILE_UPDATED audit rows (not process memory).
    const out = await updateProfile(ctx.actionCtx(), { displayName: input.display_name });
    if (!out.ok && out.code === 'rate_limited') {
      throw limited();
    }
    const res = unwrapAction(out);
    // A no-op writes no audit row, and a write tool that audits nothing is refused; refuse
    // it plainly instead (same as me_update_privacy_settings).
    if (res.changed.length === 0) {
      throw unchanged();
    }
    return {
      audit_log_id: ctx.auditLogId(),
      result: { display_name: asUntrusted(res.displayName ?? input.display_name) },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx) {
      return hashBeforeImage({ displayName: await currentName(ctx) });
    },
    async preview(ctx, input) {
      if (
        (await countMcpProfileChanges(ctx.db, ctx.principal.userId, ctx.now())) >=
        PROFILE_CHANGES_PER_DAY
      ) {
        throw limited();
      }
      const before = await currentName(ctx);
      if (before === input.display_name) {
        throw unchanged();
      }
      return {
        beforeHash: await hashBeforeImage({ displayName: before }),
        diff: [{ after: ut(input.display_name), before: ut(before), field: 'display_name' }],
        targets: [ctx.principal.userId],
        will_change: 'Change your display name.',
      };
    },
  },
);
