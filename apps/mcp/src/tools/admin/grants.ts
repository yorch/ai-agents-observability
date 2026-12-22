import { approveGrant, revokeGrant } from '@ai-agents-observability/actions';
import { adminApproveGrants, adminRevokeGrant } from '@ai-agents-observability/schemas';

import {
  type DiffEntry,
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  toolErrorFromAction,
  unwrapAction,
} from '../registry';
import {
  applied,
  entry,
  iso,
  isUuid,
  lockRows,
  notFound,
  personForApproval,
  text,
  uuidOrNotFound,
} from './shared';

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

/** `"login" (user <id>)`. The name is recorded text, so the id is what identifies the person. */
type Person = {
  id: string;
  displayName: string | null;
  email: string | null;
  githubLogin: string | null;
};
const PERSON_SELECT = { displayName: true, email: true, githubLogin: true, id: true } as const;
const personText = (id: string, u: Person | undefined): string =>
  u ? `${JSON.stringify(personForApproval(u))} (user ${id})` : `user ${id}, who no longer exists`;

const SESSION_REASON = 'owner of the one session named by a grant request, for an ORG_ADMIN';

/**
 * WHO gains access to WHAT and why (review F10), one diff entry per fact, so an approver
 * reads each one in full: nothing here is clipped.
 */
async function describeGrants(
  ctx: ToolCtx,
  grants: readonly GrantRow[],
  change: 'approve' | 'revoke',
): Promise<DiffEntry[]> {
  const sessionIds = grants.flatMap((g) => (g.targetSessionId ? [g.targetSessionId] : []));
  const sessions =
    sessionIds.length === 0
      ? []
      : await ctx.allRunsDb(SESSION_REASON).session.findMany({
          select: { sessionId: true, userId: true },
          where: { sessionId: { in: sessionIds } },
        });
  const ownerOf = new Map(sessions.map((x) => [x.sessionId, x.userId]));
  const userIds = new Set([
    ...grants.map((g) => g.granteeUserId),
    ...grants.flatMap((g) => (g.targetUserId ? [g.targetUserId] : [])),
    ...ownerOf.values(),
  ]);
  const users: Person[] = await ctx.db.user.findMany({
    select: PERSON_SELECT,
    where: { id: { in: [...userIds] } },
  });
  const byId = new Map(users.map((u) => [u.id, u]));
  const person = (id: string) => personText(id, byId.get(id));

  const target = (g: GrantRow): string => {
    if (g.targetSessionId) {
      const owner = ownerOf.get(g.targetSessionId);
      return owner
        ? `session ${g.targetSessionId} of ${person(owner)}`
        : `session ${g.targetSessionId}, which does not exist`;
    }
    if (g.targetUserId) {
      return byId.has(g.targetUserId)
        ? `all sessions of ${person(g.targetUserId)}`
        : `${person(g.targetUserId)}${change === 'approve' ? '; this request will be closed, not approved' : ''}`;
    }
    return 'an unspecified target';
  };
  return grants.flatMap((g, i) => {
    const label = grants.length === 1 ? 'grant' : `grant ${i + 1} of ${grants.length}`;
    const fact = (name: string, value: string | null) =>
      change === 'approve'
        ? entry(`${label}: ${name}`, null, text(value))
        : entry(`${label}: ${name}`, text(value), null);
    return [
      fact('person', person(g.granteeUserId)),
      fact('access to', target(g)),
      fact('scope', g.scope),
      fact('reason they gave', g.justification ?? null),
      fact('id', g.id),
    ];
  });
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
    let closed = false;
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
        // A request whose target user was erased is closed by the domain (revoked, with an
        // audit row) and reported as a conflict. That is a change to keep, not a refusal.
        const now = await ctx.db.accessGrant.findUnique({
          select: { grantedAt: true, revokedAt: true },
          where: { id },
        });
        if (now && now.grantedAt === null && now.revokedAt !== null) {
          closed = true;
          skipped.push({ id, reason: 'target_missing' });
          continue;
        }
        skipped.push({ id, reason: 'not_pending' });
      } else {
        // forbidden / audit_unavailable / anything unexpected: abort and roll back.
        throw toolErrorFromAction(outcome.code);
      }
      firstRefusal ??= toolErrorFromAction(outcome.code);
    }
    if (approved.length === 0 && !closed && firstRefusal) {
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
        throw new McpToolError(
          'conflict',
          'A grant is no longer pending. Read the grants section of admin_get_settings and send only pending ids.',
        );
      }
      const expires = new Date(ctx.now().getTime() + input.hours * 3_600_000).toISOString();
      return {
        beforeHash: await hashBeforeImage(grants.map(grantState)),
        diff: [
          entry('grants_approved', 0, grants.length),
          entry('expires_at', null, text(expires)),
          entry('hours', null, input.hours),
          ...(await describeGrants(ctx, grants, 'approve')),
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
        throw new McpToolError('conflict', 'The grant is already revoked. Nothing more to do.');
      }
      return {
        beforeHash: await hashBeforeImage(grantState(grant)),
        diff: [entry('revoked', false, true), ...(await describeGrants(ctx, [grant], 'revoke'))],
        targets: [grant.id],
        will_change: 'Revoke this access grant immediately',
      };
    },
  },
);

export const grantTools: readonly RegisteredTool[] = [approve, revoke];
