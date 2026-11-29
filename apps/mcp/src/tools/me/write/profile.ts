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

/**
 * Applied changes in the last day (review F7). Consumed confirmations are deleted by GC
 * about an hour after they expire, so counting them alone only enforced ~5 per HOUR. The
 * durable part is therefore backed by an in-process ledger of applied changes per user that
 * lives for the full day.
 *
 * SINGLE-REPLICA ASSUMPTION (apps/mcp runs one replica; helm uses Recreate): the ledger is
 * per process and resets on restart. A durable counter needs a new AuditAction value (a
 * migration in packages/db), which is deferred; until then a restart can grant at most one
 * extra window of 5 changes.
 */
const LEDGER_MAX_USERS = 10_000;
const ledger = new Map<string, number[]>();

/** Test seam. */
export function resetProfileLedger(): void {
  ledger.clear();
}

function ledgerCount(userId: string, nowMs: number): number {
  const kept = (ledger.get(userId) ?? []).filter((t) => t > nowMs - DAY_MS);
  if (kept.length === 0) {
    ledger.delete(userId);
  } else {
    ledger.set(userId, kept);
  }
  return kept.length;
}

function ledgerAdd(userId: string, nowMs: number): void {
  const kept = ledger.get(userId) ?? [];
  kept.push(nowMs);
  ledger.delete(userId);
  ledger.set(userId, kept);
  if (ledger.size > LEDGER_MAX_USERS) {
    const oldest = ledger.keys().next();
    if (!oldest.done) {
      ledger.delete(oldest.value);
    }
  }
}

function ledgerRemove(userId: string, nowMs: number): void {
  const kept = ledger.get(userId);
  const i = kept ? kept.lastIndexOf(nowMs) : -1;
  if (kept && i >= 0) {
    kept.splice(i, 1);
  }
}

async function changesInLastDay(ctx: ToolCtx): Promise<number> {
  const nowMs = ctx.now().getTime();
  const consumed = await ctx.db.oAuthConfirmation.count({
    where: {
      consumedAt: { gte: new Date(nowMs - DAY_MS) },
      tool: meUpdateProfile.name,
      userId: ctx.principal.userId,
    },
  });
  // The ledger holds applied changes only; consumed rows also include the one for THIS call.
  return Math.max(consumed, ledgerCount(ctx.principal.userId, nowMs));
}

const limited = () =>
  new McpToolError('rate_limited', 'You can change your display name at most 5 times per day.');

export const updateProfileTool = defineTool(
  meUpdateProfile,
  async (ctx, input) => {
    const userId = ctx.principal.userId;
    const nowMs = ctx.now().getTime();
    // The ledger counts applied changes only (this call is not in it yet); the consumed
    // confirmation for this call is in the DB count, hence the `>` there.
    const consumed = await ctx.db.oAuthConfirmation.count({
      where: {
        consumedAt: { gte: new Date(nowMs - DAY_MS) },
        tool: meUpdateProfile.name,
        userId,
      },
    });
    if (
      consumed > PROFILE_CHANGES_PER_DAY ||
      ledgerCount(userId, nowMs) >= PROFILE_CHANGES_PER_DAY
    ) {
      throw limited();
    }
    // Reserve before the await so two concurrent confirmations cannot both pass.
    ledgerAdd(userId, nowMs);
    try {
      const res = unwrapAction(
        await updateProfile(ctx.actionCtx(), { displayName: input.display_name }),
      );
      return {
        audit_log_id: ctx.auditLogId(),
        result: { display_name: asUntrusted(res.displayName ?? input.display_name) },
        status: 'applied' as const,
      };
    } catch (err) {
      ledgerRemove(userId, nowMs);
      throw err;
    }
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
