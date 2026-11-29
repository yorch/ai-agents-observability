import { updateProfile } from '@ai-agents-observability/actions';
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

/** Design 4.2: at most 5 display-name changes per user per day. */
export const PROFILE_CHANGES_PER_DAY = 5;
const DAY_MS = 86_400_000;

async function currentName(ctx: ToolCtx): Promise<string | null> {
  const row = await ctx.db.user.findUnique({
    select: { displayName: true },
    where: { id: ctx.principal.userId },
  });
  return row?.displayName ?? null;
}

/** Applied changes in the last day = consumed confirmations of this tool (no audit row exists). */
async function changesInLastDay(ctx: ToolCtx): Promise<number> {
  return ctx.db.oAuthConfirmation.count({
    where: {
      consumedAt: { gte: new Date(ctx.now().getTime() - DAY_MS) },
      tool: meUpdateProfile.name,
      userId: ctx.principal.userId,
    },
  });
}

const limited = () =>
  new McpToolError('rate_limited', 'You can change your display name at most 5 times per day.');

export const updateProfileTool = defineTool(
  meUpdateProfile,
  async (ctx, input) => {
    // The confirmation consumed for this very call is already counted.
    if ((await changesInLastDay(ctx)) > PROFILE_CHANGES_PER_DAY) {
      throw limited();
    }
    const res = unwrapAction(
      await updateProfile(ctx.actionCtx(), { displayName: input.display_name }),
    );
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
      if ((await changesInLastDay(ctx)) >= PROFILE_CHANGES_PER_DAY) {
        throw limited();
      }
      const before = await currentName(ctx);
      return {
        beforeHash: await hashBeforeImage({ displayName: before }),
        diff: [{ after: ut(input.display_name), before: ut(before), field: 'display_name' }],
        targets: [ctx.principal.userId],
        will_change: 'Change your display name.',
      };
    },
  },
);
