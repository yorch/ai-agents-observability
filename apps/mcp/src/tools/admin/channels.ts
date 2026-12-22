import {
  addChannel,
  channelTarget,
  deleteChannel,
  setChannelEnabled,
  validateAlertTarget,
} from '@ai-agents-observability/actions';
import {
  adminAddAlertChannel,
  adminDeleteAlertChannel,
  adminSetAlertChannelEnabled,
} from '@ai-agents-observability/schemas';

import {
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  unwrapAction,
} from '../registry';
import {
  applied,
  assertTierHeld,
  describeTarget,
  entry,
  lockRows,
  notFound,
  text,
  uuidOrNotFound,
} from './shared';

async function loadChannel(ctx: ToolCtx, channelId: string) {
  await lockRows(ctx, 'alert_channel_config', [uuidOrNotFound(channelId)]);
  const row = await ctx.db.alertChannelConfig.findUnique({
    where: { id: uuidOrNotFound(channelId) },
  });
  if (!row) {
    throw notFound();
  }
  return row;
}

/** The before-image covers the stored target: a retarget since the preview is a conflict. */
function channelState(row: { id: string; channelType: string; config: unknown; enabled: boolean }) {
  return {
    channelType: row.channelType,
    config: row.config,
    enabled: row.enabled,
    id: row.id,
  };
}

/**
 * Cheap, offline pre-check so an approval is never requested for a target the domain will
 * refuse. The authoritative check (`validateAlertTarget`, including DNS) runs inside
 * `addChannel`, outside the write transaction, when the change is applied.
 */
async function precheckTarget(type: 'slack_webhook' | 'email', target: string): Promise<string> {
  if (type === 'email') {
    const r = await validateAlertTarget('email', target);
    if (!r.ok) {
      throw new McpToolError(
        'invalid_input',
        'This target cannot be used. Send an https://hooks.slack.com/ webhook URL, or a plain email address, matching type.',
      );
    }
    return r.value;
  }
  let url: URL;
  try {
    url = new URL(target.trim());
  } catch {
    throw new McpToolError(
      'invalid_input',
      'This target cannot be used. Send an https://hooks.slack.com/ webhook URL, or a plain email address, matching type.',
    );
  }
  if (url.protocol !== 'https:' || url.hostname.toLowerCase() !== 'hooks.slack.com') {
    throw new McpToolError(
      'invalid_input',
      'This target cannot be used. Send an https://hooks.slack.com/ webhook URL, or a plain email address, matching type.',
    );
  }
  return url.toString();
}

const add = defineTool(
  adminAddAlertChannel,
  async (ctx, input) => {
    const out = unwrapAction(
      await addChannel(ctx.actionCtx(), { channelType: input.type, target: input.target }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: out.channelId });
  },
  {
    // A new row has no before-image; the diff and approval bind the exact target.
    async preview(_ctx, input) {
      const value = await precheckTarget(input.type, input.target);
      return {
        beforeHash: null,
        diff: [
          entry('channel_type', null, text(input.type)),
          entry('target', null, text(await describeTarget(input.type, value))),
          entry('enabled', null, true),
        ],
        will_change: `Add a NEW alert destination that will receive alert notifications from the org (check ${
          input.type === 'email' ? 'the address' : 'the webhook and its fingerprint'
        } against the destination you expect)`,
      };
    },
  },
);

const setEnabled = defineTool(
  adminSetAlertChannelEnabled,
  async (ctx, input) => {
    const out = unwrapAction(
      await setChannelEnabled(ctx.actionCtx(), {
        channelId: input.channel_id,
        enabled: input.enabled,
      }),
    );
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.channel_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(channelState(await loadChannel(ctx, input.channel_id)));
    },
    async preview(ctx, input) {
      const row = await loadChannel(ctx, input.channel_id);
      const shown = await describeTarget(
        row.channelType,
        channelTarget(row.channelType, row.config),
      );
      return {
        beforeHash: await hashBeforeImage(channelState(row)),
        diff: [
          entry('channel_type', text(row.channelType), text(row.channelType)),
          entry('target', text(shown), text(shown)),
          entry('enabled', row.enabled, input.enabled),
        ],
        targets: [row.id],
        will_change: input.enabled
          ? 'Enable this alert channel (its stored target is validated again)'
          : 'Disable this alert channel (alert delivery to this destination stops)',
      };
    },
  },
);

const remove = defineTool(
  adminDeleteAlertChannel,
  async (ctx, input) => {
    const out = unwrapAction(await deleteChannel(ctx.actionCtx(), { channelId: input.channel_id }));
    assertTierHeld(ctx, out.tier);
    return applied(ctx, { target_id: input.channel_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(channelState(await loadChannel(ctx, input.channel_id)));
    },
    async preview(ctx, input) {
      const row = await loadChannel(ctx, input.channel_id);
      const shown = await describeTarget(
        row.channelType,
        channelTarget(row.channelType, row.config),
      );
      return {
        beforeHash: await hashBeforeImage(channelState(row)),
        diff: [
          entry('channel_type', text(row.channelType), null),
          entry('target', text(shown), null),
        ],
        targets: [row.id],
        will_change: 'Delete this alert channel',
      };
    },
  },
);

export const channelTools: readonly RegisteredTool[] = [add, setEnabled, remove];
