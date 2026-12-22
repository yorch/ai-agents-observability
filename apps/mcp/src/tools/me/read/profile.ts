import { getOwnProfile } from '@ai-agents-observability/queries/me-read-queries';
import { meGetProfile, type Scope } from '@ai-agents-observability/schemas';

import { defineTool, McpToolError } from '../../registry';
import { text, textOrNull } from './shared';

const TEAM_ROLES = ['MEMBER', 'LEAD', 'MAINTAINER'] as const;
type TeamRole = (typeof TEAM_ROLES)[number];

/** Identity, org role and active teams from the database; scopes and tools from the call itself. */
export const meGetProfileTool = defineTool(meGetProfile, async (ctx) => {
  const profile = await getOwnProfile(ctx.principal.userId);
  if (!profile) {
    throw new McpToolError('not_found', 'Your account was not found. Reconnect.');
  }
  return {
    display_name: textOrNull(profile.displayName),
    effective_tools: ctx.effectiveTools(),
    email: text(profile.email ?? ''),
    granted_scopes: [...ctx.principal.channel.scopes].sort() as Scope[],
    // The live role the pipeline checked at request start, not a cached one.
    org_role: ctx.principal.orgRole,
    teams: profile.teams.map((t) => ({
      name: text(t.name),
      role: (TEAM_ROLES as readonly string[]).includes(t.role) ? (t.role as TeamRole) : 'MEMBER',
      slug: text(t.slug),
    })),
    user_id: profile.userId,
  };
});
