import {
  PRIVACY_DEFAULTS,
  PRIVACY_KEYS,
  type PrivacySettings,
  type PrivacyUpdate,
  updatePrivacySettings,
} from '@ai-agents-observability/actions';
import { meUpdatePrivacySettings } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';

async function currentSettings(ctx: ToolCtx): Promise<PrivacySettings> {
  const row = await ctx.db.visibilityPolicy.findUnique({ where: { userId: ctx.principal.userId } });
  const out: PrivacySettings = { ...PRIVACY_DEFAULTS };
  if (row) {
    for (const k of PRIVACY_KEYS) {
      out[k] = row[k];
    }
  }
  return out;
}

function requested(
  input: Partial<Record<keyof PrivacySettings, boolean | undefined>>,
): PrivacyUpdate {
  const out: PrivacyUpdate = {};
  for (const k of PRIVACY_KEYS) {
    const v = input[k];
    if (typeof v === 'boolean') {
      out[k] = v;
    }
  }
  return out;
}

const noop = () =>
  new McpToolError(
    'conflict',
    'None of those privacy settings would change: they already have these values. me_get_privacy_settings shows them.',
  );

export const updatePrivacyTool = defineTool(
  meUpdatePrivacySettings,
  async (ctx, input) => {
    const res = unwrapAction(await updatePrivacySettings(ctx.actionCtx(), requested(input)));
    if (!res.changed) {
      // A no-op writes no audit row; refuse rather than apply an unaudited tier-2 write.
      throw noop();
    }
    return {
      audit_log_id: ctx.auditLogId(),
      result: res.after,
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx) {
      return hashBeforeImage(await currentSettings(ctx));
    },
    async preview(ctx, input) {
      const before = await currentSettings(ctx);
      const want = requested(input);
      const changed = PRIVACY_KEYS.filter((k) => want[k] !== undefined && want[k] !== before[k]);
      if (changed.length === 0) {
        throw noop();
      }
      return {
        beforeHash: await hashBeforeImage(before),
        diff: changed.map((k) => ({ after: want[k] ?? before[k], before: before[k], field: k })),
        targets: [ctx.principal.userId],
        will_change:
          'Change who can see your usage metadata and transcripts, and whether the judge may analyse them.',
      };
    },
  },
);
