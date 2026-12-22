import { revokeShare, shareSession } from '@ai-agents-observability/actions';
import {
  agentDisplayName,
  meRevokeSessionShare,
  meShareSession,
} from '@ai-agents-observability/schemas';

import type { ToolCtx } from '../../registry';
import { defineTool, hashBeforeImage, McpToolError, unwrapAction } from '../../registry';
import { ownSession, requireUuid, ut } from './shared';

const DAY_MS = 86_400_000;

/** What the session is, so an approver does not have to recognise it by its id. */
async function sessionLabel(ctx: ToolCtx, sessionId: string): Promise<string> {
  const s = await ctx.db.session.findFirst({
    select: {
      agentType: true,
      gitBranch: true,
      repo: { select: { githubName: true, githubOwner: true } },
      startedAt: true,
      userMessageCount: true,
    },
    where: { sessionId, userId: ctx.principal.userId },
  });
  if (!s) {
    return sessionId;
  }
  const prompts = `${s.userMessageCount} ${s.userMessageCount === 1 ? 'prompt' : 'prompts'}`;
  return [
    s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : 'no repository',
    ...(s.gitBranch ? [`branch ${s.gitBranch}`] : []),
    `started ${s.startedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC`,
    agentDisplayName(s.agentType),
    prompts,
  ].join(', ');
}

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
    const outcome = await shareSession(ctx.actionCtx(), {
      days: input.days,
      email: input.recipient_email,
      sessionId: input.session_id,
    });
    // The session was just checked by the before-image, so what is missing is the recipient.
    // The web form says the same at the same point (on submit); the address is not echoed.
    if (!outcome.ok && outcome.code === 'not_found') {
      throw new McpToolError(
        'not_found',
        'No active account uses that email address. The recipient must sign in here once before you can share with them.',
      );
    }
    const res = unwrapAction(outcome);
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
      const recipient = input.recipient_email.trim().toLowerCase();
      // Refused before a web approval is spent on it. Only the caller's own address is
      // compared: whether any OTHER address has an account is not revealed by a preview.
      const self = await ctx.db.user.findUnique({
        select: { email: true },
        where: { id: ctx.principal.userId },
      });
      if (self?.email?.trim().toLowerCase() === recipient) {
        throw new McpToolError(
          'forbidden',
          'You cannot share a session with yourself. Send the email of someone else.',
        );
      }
      const session = ut(await sessionLabel(ctx, input.session_id));
      return {
        beforeHash: await hashBeforeImage({ live: await liveShareIds(ctx, input.session_id) }),
        diff: [
          { after: session, before: session, field: 'session' },
          {
            after: ut(recipient),
            before: null,
            field: 'recipient',
          },
          { after: input.days, before: null, field: 'days' },
        ],
        targets: [input.session_id],
        will_change:
          'Give the recipient read access to this session, including its transcript, until the share expires. Check the address: if no active account here uses it, nothing is shared.',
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
  // By person, only shares the owner made are candidates. By id, access an admin approved is
  // found too, so the caller is told why it is not theirs to end.
  const grant = await ctx.db.accessGrant.findFirst({
    select: {
      expiresAt: true,
      grantedByUserId: true,
      granteeUserId: true,
      id: true,
      revokedAt: true,
    },
    where:
      input.grant_id !== undefined
        ? {
            id: requireUuid(input.grant_id, 'grant_id'),
            targetSessionId: input.session_id,
          }
        : {
            grantedAt: { not: null },
            grantedByUserId: ctx.principal.userId,
            granteeUserId: requireUuid(input.grantee_user_id ?? '', 'grantee_user_id'),
            revokedAt: null,
            targetSessionId: input.session_id,
          },
  });
  if (!grant) {
    throw new McpToolError(
      'not_found',
      'Share not found. me_get_session with include ["shares"] lists them.',
    );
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
        throw new McpToolError('conflict', 'That share was already revoked. Nothing more to do.');
      }
      // The owner ends shares they made. Access an admin approved is not theirs to end.
      if (grant.grantedByUserId !== ctx.principal.userId) {
        throw new McpToolError(
          'forbidden',
          'An admin approved this access. You can see it, but only an org admin can end it. Ask one.',
        );
      }
      const who = await ctx.db.user.findUnique({
        select: { displayName: true, email: true, githubLogin: true },
        where: { id: grant.granteeUserId },
      });
      const recipient = ut(
        who?.email ?? who?.githubLogin ?? who?.displayName ?? grant.granteeUserId,
      );
      const session = ut(await sessionLabel(ctx, input.session_id));
      return {
        beforeHash: await revokeImage(grant),
        diff: [
          { after: session, before: session, field: 'session' },
          { after: null, before: recipient, field: 'recipient' },
          { after: true, before: false, field: 'revoked' },
        ],
        targets: [input.session_id, grant.id],
        will_change: 'Revoke this share. The recipient loses access to the session immediately.',
      };
    },
  },
);
