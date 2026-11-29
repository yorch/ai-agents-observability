import { requestGrant } from '@ai-agents-observability/actions';
import type { PrismaClient } from '@ai-agents-observability/db';
import { grantsListMine, grantsRequest } from '@ai-agents-observability/schemas';
import { requireUuid, ut } from '../me/write/shared';
import type { RegisteredTool, ToolCtx } from '../registry';
import { asUntrusted, defineTool, McpToolError, unwrapAction } from '../registry';

type GrantRow = {
  id: string;
  granteeUserId: string;
  targetUserId: string | null;
  targetSessionId: string | null;
  scope: 'SINGLE_SESSION' | 'USER_SESSIONS';
  justification: string;
  requestedAt: Date;
  grantedAt: Date | null;
  expiresAt: Date | null;
  revokedAt: Date | null;
};

type Cursor = { at: string; id: string };

function statusOf(g: GrantRow, now: Date): 'pending' | 'active' | 'expired' | 'revoked' {
  if (g.revokedAt) {
    return 'revoked';
  }
  if (!g.grantedAt) {
    return 'pending';
  }
  return g.expiresAt && g.expiresAt <= now ? 'expired' : 'active';
}

const listMineTool = defineTool(grantsListMine, async (ctx, input) => {
  const userId = ctx.principal.userId;
  const after = input.cursor ? await ctx.cursor.decode<Cursor>(input.cursor) : null;
  const at = after ? new Date(after.at) : null;
  const rows = (await ctx.db.accessGrant.findMany({
    orderBy: [{ requestedAt: 'desc' }, { id: 'desc' }],
    take: input.limit + 1,
    where: {
      granteeUserId: userId,
      ...(after && at
        ? {
            OR: [{ requestedAt: { lt: at } }, { id: { lt: after.id }, requestedAt: at }],
          }
        : {}),
    },
  })) as GrantRow[];
  const page = rows.slice(0, input.limit);
  const last = page[page.length - 1];
  const now = ctx.now();
  return {
    items: page.map((g) => ({
      expires_at: g.expiresAt?.toISOString() ?? null,
      grant_id: g.id,
      granted_at: g.grantedAt?.toISOString() ?? null,
      grantee_user_id: g.granteeUserId,
      justification: asUntrusted(g.justification),
      requested_at: g.requestedAt.toISOString(),
      revoked_at: g.revokedAt?.toISOString() ?? null,
      scope: g.scope,
      status: statusOf(g, now),
      target_session_id: g.targetSessionId,
      target_user_id: g.targetUserId,
    })),
    next_cursor:
      rows.length > input.limit && last
        ? await ctx.cursor.encode({
            at: last.requestedAt.toISOString(),
            id: last.id,
          } satisfies Cursor)
        : null,
    truncated: false,
  };
});

/** The target must exist; requesters can already see the org, so this leaks nothing new. */
async function assertTargetExists(
  ctx: ToolCtx,
  input: { target_session_id?: string | undefined; target_user_id?: string | undefined },
): Promise<void> {
  const db: PrismaClient = ctx.allRunsDb('grant target existence, requester-only preview');
  if (input.target_session_id !== undefined) {
    const id = requireUuid(input.target_session_id, 'target_session_id');
    if (!(await db.session.findFirst({ select: { sessionId: true }, where: { sessionId: id } }))) {
      throw new McpToolError('not_found', 'Target session not found.');
    }
  }
  if (input.target_user_id !== undefined) {
    const id = requireUuid(input.target_user_id, 'target_user_id');
    if (!(await db.user.findFirst({ select: { id: true }, where: { deactivatedAt: null, id } }))) {
      throw new McpToolError('not_found', 'Target user not found.');
    }
  }
}

const requestTool = defineTool(
  grantsRequest,
  async (ctx, input) => {
    await assertTargetExists(ctx, input);
    const res = unwrapAction(
      await requestGrant(ctx.actionCtx(), {
        justification: input.justification,
        scope: input.scope,
        targetSessionId: input.target_session_id ?? null,
        targetUserId: input.target_user_id ?? null,
      }),
    );
    const row = await ctx.db.accessGrant.findFirst({
      select: { requestedAt: true },
      where: { id: res.id },
    });
    return {
      audit_log_id: ctx.auditLogId(),
      result: { grant_id: res.id, requested_at: (row?.requestedAt ?? ctx.now()).toISOString() },
      status: 'applied' as const,
    };
  },
  {
    async preview(ctx, input) {
      await assertTargetExists(ctx, input);
      return {
        diff: [
          { after: ut(input.scope), before: null, field: 'scope' },
          {
            after: ut(input.target_session_id ?? input.target_user_id),
            before: null,
            field: 'target',
          },
          { after: ut(input.justification.trim()), before: null, field: 'justification' },
        ],
        targets: [input.target_session_id ?? input.target_user_id ?? ''],
        will_change:
          'File a pending access request. It confers nothing until a different org admin approves it.',
      };
    },
  },
);

export const tools: readonly RegisteredTool[] = [listMineTool, requestTool];
