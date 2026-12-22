import { decideOrgRoleChange, decideTeamRoleChange } from '@ai-agents-observability/access';
import {
  retentionImpact,
  setOrgRole,
  setTeamRetention,
  setTeamRole,
} from '@ai-agents-observability/actions';
import {
  adminSetOrgRole,
  adminSetTeamRetention,
  adminSetTeamRole,
} from '@ai-agents-observability/schemas';

import {
  defineTool,
  hashBeforeImage,
  McpToolError,
  type RegisteredTool,
  type ToolCtx,
  unwrapAction,
} from '../registry';
import { applied, entry, iso, notFound, personForApproval, text, uuidOrNotFound } from './shared';

async function loadUser(ctx: ToolCtx, userId: string) {
  const user = await ctx.db.user.findUnique({
    select: {
      deactivatedAt: true,
      displayName: true,
      email: true,
      githubLogin: true,
      id: true,
      orgRole: true,
    },
    where: { id: uuidOrNotFound(userId) },
  });
  if (!user || user.deactivatedAt !== null) {
    throw notFound();
  }
  return user;
}

async function loadTeam(ctx: ToolCtx, slug: string) {
  const team = await ctx.db.team.findUnique({
    select: { githubSlug: true, id: true, name: true, retentionDays: true },
    where: { githubSlug: slug },
  });
  if (!team) {
    throw notFound();
  }
  return team;
}

const ORG_DENIAL_MESSAGE = {
  admin_promotion_not_allowed:
    'Granting the org admin role is not allowed over MCP; use the web UI.',
  admin_target_not_allowed: "Changing an org admin's role is not allowed over MCP; use the web UI.",
  invalid_role: 'That role cannot be set here. Use one listed in the input schema.',
  self_role_change: 'You cannot change your own role; ask another admin.',
} as const;

const orgRole = defineTool(
  adminSetOrgRole,
  async (ctx, input) => {
    unwrapAction(
      await setOrgRole(ctx.actionCtx(), {
        role: input.role,
        userId: uuidOrNotFound(input.user_id),
      }),
    );
    return applied(ctx, { target_id: input.user_id });
  },
  {
    async beforeImage(ctx, input) {
      const u = await loadUser(ctx, input.user_id);
      return hashBeforeImage({ id: u.id, orgRole: u.orgRole });
    },
    async preview(ctx, input) {
      const user = await loadUser(ctx, input.user_id);
      // The MCP policy is applied here too, so no approval is requested for a refusal.
      const decision = decideOrgRoleChange(ctx.actionCtx().policy, {
        actorUserId: ctx.principal.userId,
        newRole: input.role,
        targetCurrentRole: user.orgRole,
        targetUserId: user.id,
      });
      if (!decision.ok) {
        throw new McpToolError(
          decision.reason === 'invalid_role' ? 'invalid_input' : 'forbidden',
          ORG_DENIAL_MESSAGE[decision.reason],
        );
      }
      return {
        beforeHash: await hashBeforeImage({ id: user.id, orgRole: user.orgRole }),
        diff: [
          entry('user', text(personForApproval(user)), text(personForApproval(user))),
          entry('org_role', text(user.orgRole), text(input.role)),
        ],
        targets: [user.id],
        will_change: 'Change the org role of this user',
      };
    },
  },
);

const teamRole = defineTool(
  adminSetTeamRole,
  async (ctx, input) => {
    const team = await loadTeam(ctx, input.team);
    unwrapAction(
      await setTeamRole(ctx.actionCtx(), {
        role: input.role,
        teamId: team.id,
        userId: uuidOrNotFound(input.user_id),
      }),
    );
    return applied(ctx, { target_id: input.user_id });
  },
  {
    async beforeImage(ctx, input) {
      const { member } = await loadMember(ctx, input.team, input.user_id);
      return hashBeforeImage({ role: member.roleInTeam, userId: input.user_id });
    },
    async preview(ctx, input) {
      // F15: refuse self changes before any approval is requested.
      const decision = decideTeamRoleChange(ctx.actionCtx().policy, {
        actorUserId: ctx.principal.userId,
        newRole: input.role,
        targetUserId: input.user_id,
      });
      if (!decision.ok) {
        throw new McpToolError(
          decision.reason === 'invalid_role' ? 'invalid_input' : 'forbidden',
          ORG_DENIAL_MESSAGE[decision.reason],
        );
      }
      const { member, team, user } = await loadMember(ctx, input.team, input.user_id);
      return {
        beforeHash: await hashBeforeImage({ role: member.roleInTeam, userId: input.user_id }),
        diff: [
          entry('team', text(team.githubSlug), text(team.githubSlug)),
          entry('user', text(personForApproval(user)), text(personForApproval(user))),
          entry('team_role', text(member.roleInTeam), text(input.role)),
        ],
        targets: [team.id, user.id],
        will_change: 'Change the team role of this member',
      };
    },
  },
);

async function loadMember(ctx: ToolCtx, slug: string, userId: string) {
  const team = await loadTeam(ctx, slug);
  const user = await loadUser(ctx, userId);
  const member = await ctx.db.teamMember.findUnique({
    where: { teamId_userId: { teamId: team.id, userId: user.id } },
  });
  if (!member || member.leftAt !== null) {
    throw notFound();
  }
  return { member, team, user };
}

/** Shown in place of a date while the `sweep-retention` job is disabled. */
const CLEANUP_OFF = 'none while the sweep-retention job is switched off';

const retention = defineTool(
  adminSetTeamRetention,
  async (ctx, input) => {
    const team = await loadTeam(ctx, input.team);
    unwrapAction(
      await setTeamRetention(ctx.actionCtx(), {
        retentionDays: input.retention_days,
        teamId: team.id,
      }),
    );
    return applied(ctx, { retention_days: input.retention_days });
  },
  {
    async beforeImage(ctx, input) {
      const team = await loadTeam(ctx, input.team);
      return hashBeforeImage({ id: team.id, retentionDays: team.retentionDays });
    },
    async preview(ctx, input) {
      const team = await loadTeam(ctx, input.team);
      if (
        input.retention_days !== null &&
        input.retention_days < ctx.actionCtx().policy.minRetentionDays
      ) {
        throw new McpToolError(
          'invalid_input',
          'Retention is below the minimum allowed over MCP. Send 30 days or more.',
        );
      }
      const impact = await retentionImpact(ctx.db, ctx.now(), {
        ...ctx.retention,
        retentionDays: input.retention_days,
        teamId: team.id,
      });
      if (!impact) {
        throw notFound();
      }
      return {
        beforeHash: await hashBeforeImage({ id: team.id, retentionDays: team.retentionDays }),
        diff: [
          entry('team', text(team.githubSlug), text(team.githubSlug)),
          entry('retention_days', team.retentionDays, input.retention_days),
          entry('transcripts_deleted_at_next_cleanup', impact.current, impact.count),
          entry(
            'next_cleanup',
            text(iso(impact.cleanupAt) ?? CLEANUP_OFF),
            text(iso(impact.cleanupAt) ?? CLEANUP_OFF),
          ),
        ],
        targets: [team.id],
        will_change:
          impact.count > impact.current
            ? 'Change transcript retention for this team. The next cleanup permanently deletes the number of stored transcripts shown'
            : 'Change the transcript retention override for this team. It deletes no more stored transcripts than now',
      };
    },
  },
);

export const roleTools: readonly RegisteredTool[] = [orgRole, teamRole, retention];
