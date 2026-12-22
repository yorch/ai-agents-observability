import { revokeShare, shareSession } from '@ai-agents-observability/actions';
import { meRevokeSessionShare, meShareSession } from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';
import { ownSession, requireUuid, ut } from './shared';

const DAY_MS = 86_400_000;

/** Ids of the shares currently live on the session: the state a new share is judged against. */
async function liveShareIds(ctx: ToolCtx, sessionId: string): Promise<string[]> {
  const rows = await ctx.db.accessGrant.findMany({
    select: { id: true },
    where: {
      expiresAt: { gt: ctx.now() },
      grantedAt: { not: null },
      revokedAt: null,
      targetSessionId: sessionId,
    },
  });
  return rows.map((r) => r.id).sort();
}

export const shareSessionTool = defineTool(
  meShareSession,
  async (ctx, input) => {
    const res = unwrapAction(
      await shareSession(ctx.actionCtx(), {
        days: input.days,
        email: input.recipient_email,
        sessionId: input.session_id,
      }),
    );
    const grant = await ctx.db.accessGrant.findFirst({
      select: { expiresAt: true },
      where: { id: res.grantId },
    });
    const expires = grant?.expiresAt ?? new Date(ctx.now().getTime() + res.days * DAY_MS);
    return {
      audit_log_id: ctx.auditLogId(),
      result: { expires_at: expires.toISOString(), grant_id: res.grantId },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx, input) {
      await ownSession(ctx, input.session_id);
      return hashBeforeImage({ live: await liveShareIds(ctx, input.session_id) });
    },
    async preview(ctx, input) {
      await ownSession(ctx, input.session_id);
      return {
        beforeHash: await hashBeforeImage({ live: await liveShareIds(ctx, input.session_id) }),
        diff: [
          {
            after: ut(input.recipient_email.trim().toLowerCase()),
            before: null,
            field: 'recipient',
          },
          { after: input.days, before: null, field: 'days' },
        ],
        targets: [input.session_id],
        will_change:
          'Give the recipient read access to this session, including its transcript, until the share expires.',
      };
    },
  },
);

type RevokeInput = {
  session_id: string;
  grant_id?: string | undefined;
  grantee_user_id?: string | undefined;
};

async function resolveShare(ctx: ToolCtx, input: RevokeInput) {
  await ownSession(ctx, input.session_id);
  // Only shares the owner made: an admin-approved investigation grant is not theirs to end.
  const grantedByUserId = ctx.principal.userId;
  const grant = await ctx.db.accessGrant.findFirst({
    select: { expiresAt: true, id: true, revokedAt: true },
    where:
      input.grant_id !== undefined
        ? {
            grantedByUserId,
            id: requireUuid(input.grant_id, 'grant_id'),
            targetSessionId: input.session_id,
          }
        : {
            grantedAt: { not: null },
            grantedByUserId,
            granteeUserId: requireUuid(input.grantee_user_id ?? '', 'grantee_user_id'),
            revokedAt: null,
            targetSessionId: input.session_id,
          },
  });
  if (!grant) {
    throw new McpToolError('not_found', 'Share not found.');
  }
  return grant;
}

const revokeImage = (g: { id: string; revokedAt: Date | null }) =>
  hashBeforeImage({ id: g.id, revokedAt: g.revokedAt?.toISOString() ?? null });

export const revokeShareTool = defineTool(
  meRevokeSessionShare,
  async (ctx, input) => {
    const grant = await resolveShare(ctx, input);
    unwrapAction(
      await revokeShare(ctx.actionCtx(), { grantId: grant.id, sessionId: input.session_id }),
    );
    return {
      audit_log_id: ctx.auditLogId(),
      result: { target_id: grant.id },
      status: 'applied' as const,
    };
  },
  {
    async beforeImage(ctx, input) {
      return revokeImage(await resolveShare(ctx, input));
    },
    async preview(ctx, input) {
      const grant = await resolveShare(ctx, input);
      if (grant.revokedAt) {
        throw new McpToolError('conflict', 'That share was already revoked.');
      }
      return {
        beforeHash: await revokeImage(grant),
        diff: [{ after: true, before: false, field: 'revoked' }],
        targets: [input.session_id, grant.id],
        will_change: 'Revoke this share. The recipient loses access to the session immediately.',
      };
    },
  },
);
