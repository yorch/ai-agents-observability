import { approveGrant, revokeGrant } from '@ai-agents-observability/actions';
import { adminApproveGrants, adminRevokeGrant } from '@ai-agents-observability/schemas';

import {
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  toolErrorFromAction,
  unwrapAction,
} from '../registry';
import { applied, entry, iso, isUuid, lockRows, notFound, text, uuidOrNotFound } from './shared';

type GrantRow = {
  id: string;
  granteeUserId: string;
  scope: string;
  grantedAt: Date | null;
  revokedAt: Date | null;
  expiresAt: Date | null;
  targetUserId?: string | null;
  targetSessionId?: string | null;
  justification?: string;
  grantee?: { githubLogin: string | null; displayName: string | null } | null;
};

function grantState(g: GrantRow) {
  return {
    expiresAt: iso(g.expiresAt),
    grantedAt: iso(g.grantedAt),
    granteeUserId: g.granteeUserId,
    id: g.id,
    revokedAt: iso(g.revokedAt),
  };
}

const clip = (value: string, max: number) =>
  value.length <= max ? value : `${value.slice(0, max)}...`;
const quote = (value: string | null | undefined, max = 60) =>
  JSON.stringify(clip((value ?? '').replace(/\s+/g, ' '), max));

/** `who gains <scope> access to <target> for N hours, because "<justification>"`. */
async function describeGrant(ctx: ToolCtx, g: GrantRow, hours: number): Promise<string> {
  const who = quote(g.grantee?.githubLogin ?? g.grantee?.displayName ?? g.granteeUserId);
  let target = 'an unspecified target';
  if (g.targetSessionId) {
    target = `session ${g.targetSessionId}`;
  } else if (g.targetUserId) {
    const u = isUuid(g.targetUserId)
      ? await ctx.db.user.findUnique({
          select: { displayName: true, githubLogin: true },
          where: { id: g.targetUserId },
        })
      : null;
    target = `all sessions of ${quote(u?.githubLogin ?? u?.displayName ?? g.targetUserId)}`;
  }
  return `${who} gains ${g.scope} access to ${target} for ${hours}h; reason ${quote(g.justification, 200)}`;
}

const SELF_REFUSAL = 'You cannot approve your own access request; ask another admin.';

/** The grants named by `ids`, in id order, or `not_found` if any is missing or malformed. */
async function loadGrants(ctx: ToolCtx, ids: readonly string[]): Promise<GrantRow[]> {
  const unique = [...new Set(ids)];
  if (unique.some((id) => !isUuid(id))) {
    throw notFound();
  }
  await lockRows(ctx, 'access_grants', unique);
  const rows = await ctx.db.accessGrant.findMany({
    include: { grantee: { select: { displayName: true, githubLogin: true } } },
    where: { id: { in: unique } },
  });
  if (rows.length !== unique.length) {
    throw notFound();
  }
  return [...rows].sort((a, b) => a.id.localeCompare(b.id));
}

const approve = defineTool(
  adminApproveGrants,
  async (ctx, input) => {
    const actionCtx = ctx.actionCtx();
    const approved: string[] = [];
    const skipped: { id: string; reason: string }[] = [];
    let firstRefusal: McpToolError | null = null;
    for (const id of [...new Set(input.grant_ids)].sort()) {
      const outcome = await approveGrant(actionCtx, { hours: input.hours, id });
      if (outcome.ok) {
        approved.push(id);
        continue;
      }
      // Each refused grant is reported; the domain's own refusal audit row (for a
      // self-approval) stays in this transaction only if something else is applied.
      if (outcome.code === 'self_action_refused') {
        skipped.push({ id, reason: 'self_approval_refused' });
      } else if (outcome.code === 'conflict') {
        skipped.push({ id, reason: 'not_pending' });
      } else {
        // forbidden / audit_unavailable / anything unexpected: abort and roll back.
        throw toolErrorFromAction(outcome.code, outcome.message);
      }
      firstRefusal ??= toolErrorFromAction(outcome.code, outcome.message);
    }
    if (approved.length === 0 && firstRefusal) {
      throw firstRefusal;
    }
    return applied(ctx, { approved, skipped });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage((await loadGrants(ctx, input.grant_ids)).map(grantState));
    },
    async preview(ctx, input) {
      const grants = await loadGrants(ctx, input.grant_ids);
      // Self-approval is refused up front on every channel: no approval is requested.
      if (grants.some((g) => g.granteeUserId === ctx.principal.userId)) {
        throw new McpToolError('forbidden', SELF_REFUSAL);
      }
      if (grants.some((g) => g.grantedAt !== null || g.revokedAt !== null)) {
        throw new McpToolError('conflict', 'A grant is no longer pending; refresh and try again.');
      }
      const expires = new Date(ctx.now().getTime() + input.hours * 3_600_000).toISOString();
      return {
        beforeHash: await hashBeforeImage(grants.map(grantState)),
        diff: [
          entry('grants_approved', 0, grants.length),
          entry('expires_at', null, text(expires)),
          entry('hours', null, input.hours),
          // WHO gains access to WHAT (review F10): grantee login, the target person or
          // session, the scope and the stated justification, each quoted and truncated.
          ...(await Promise.all(
            grants.map(async (g) =>
              entry(
                `grant ${g.id}`,
                text('pending'),
                text(await describeGrant(ctx, g, input.hours)),
              ),
            ),
          )),
        ],
        targets: grants.map((g) => g.id),
        will_change: `Give each listed person transcript access to the stated target for ${input.hours} hours`,
      };
    },
  },
);

const revoke = defineTool(
  adminRevokeGrant,
  async (ctx, input) => {
    unwrapAction(await revokeGrant(ctx.actionCtx(), { id: uuidOrNotFound(input.grant_id) }));
    return applied(ctx, { target_id: input.grant_id });
  },
  {
    async beforeImage(ctx, input) {
      return hashBeforeImage(grantState((await loadGrants(ctx, [input.grant_id]))[0] as GrantRow));
    },
    async preview(ctx, input) {
      const grant = (await loadGrants(ctx, [input.grant_id]))[0] as GrantRow;
      if (grant.revokedAt !== null) {
        throw new McpToolError('conflict', 'The grant is already revoked.');
      }
      return {
        beforeHash: await hashBeforeImage(grantState(grant)),
        diff: [entry('revoked', false, true), entry('scope', text(grant.scope), text(grant.scope))],
        targets: [grant.id],
        will_change: 'Revoke this access grant immediately',
      };
    },
  },
);

export const grantTools: readonly RegisteredTool[] = [approve, revoke];
