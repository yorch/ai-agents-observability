import {
  grantJustification,
  namesGrantTarget,
  parseGrantUser,
  requestGrant,
  resolveGrantTarget,
} from '@ai-agents-observability/actions';
import { grantsListMine, grantsRequest } from '@ai-agents-observability/schemas';
import { requireUuid, ut } from '../me/write/shared';
import type { RegisteredTool } from '../registry';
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
      // An id here would tell the requester whether the email or login they gave has an account.
      target_user_id: g.grantedAt || !namesGrantTarget(g.justification) ? g.targetUserId : null,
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

/*
 * No existence check on the target in this tool, in preview or apply. The shared
 * `requestGrant` does the same work for every target (one user-existence read, the grant row,
 * the audit row; the audit row carries no target when the user does not exist, because
 * `audit_log.target_user_id` has a foreign key) and returns the same outcome for live,
 * deactivated, erased and never-existing users, so a requester cannot probe whether an id
 * exists. The admin who reviews the request validates the target; approval closes a request
 * whose target has been erased.
 */

/** Format only (the id reaches a `::uuid` column); never a lookup. */
function assertTargetFormat(input: {
  target_session_id?: string | undefined;
  target_user?: string | undefined;
  target_user_id?: string | undefined;
}): void {
  if (input.target_session_id !== undefined) {
    requireUuid(input.target_session_id, 'target_session_id');
  }
  if (input.target_user_id !== undefined) {
    requireUuid(input.target_user_id, 'target_user_id');
  }
  if (input.target_user !== undefined && !parseGrantUser(input.target_user)) {
    throw new McpToolError(
      'invalid_input',
      'target_user: send an email address or a GitHub login, such as octocat.',
    );
  }
}

const requestTool = defineTool(
  grantsRequest,
  async (ctx, input) => {
    assertTargetFormat(input);
    // Same work and same answer whether or not the email or login has an account.
    const named = input.target_user
      ? await resolveGrantTarget(
          ctx.db,
          { scope: input.scope, session: '', user: input.target_user },
          () => crypto.randomUUID(),
        )
      : null;
    if (named && !named.ok) {
      throw new McpToolError('invalid_input', 'target_user: send an email address or a login.');
    }
    const res = unwrapAction(
      await requestGrant(ctx.actionCtx(), {
        justification: grantJustification(named?.login ?? null, input.justification),
        scope: input.scope,
        targetSessionId: input.target_session_id ?? null,
        targetUserId: named?.targetUserId ?? input.target_user_id ?? null,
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
    async preview(_ctx, input) {
      assertTargetFormat(input);
      const target = input.target_session_id ?? input.target_user_id ?? input.target_user ?? '';
      return {
        diff: [
          { after: ut(input.scope), before: null, field: 'scope' },
          {
            after: ut(target),
            before: null,
            field: 'target',
          },
          { after: ut(input.justification.trim()), before: null, field: 'justification' },
        ],
        targets: [target],
        will_change:
          'File a pending access request. It confers nothing until a different org admin approves it.',
      };
    },
  },
);

export const tools: readonly RegisteredTool[] = [listMineTool, requestTool];
