// The registered MCP tool catalogue (design section 4.2). Order is stable: me, team, org,
// grants, admin. apps/mcp builds its registry from this list; the consistency tests walk it.

import type { AnyToolMeta } from '../tool-def';
import { ADMIN_TOOLS } from './admin';
import { GRANTS_TOOLS } from './grants';
import { ME_READ_TOOLS, ME_WRITE_TOOLS } from './me';
import { ORG_TOOLS } from './org';
import { TEAM_TOOLS } from './team';

export const ALL_TOOLS: readonly AnyToolMeta[] = [
  ...ME_READ_TOOLS,
  ...ME_WRITE_TOOLS,
  ...TEAM_TOOLS,
  ...ORG_TOOLS,
  ...GRANTS_TOOLS,
  ...ADMIN_TOOLS,
];

export const TOOL_BY_NAME: ReadonlyMap<string, AnyToolMeta> = new Map(
  ALL_TOOLS.map((tool) => [tool.name, tool]),
);

export const TOOL_NAMES: readonly string[] = ALL_TOOLS.map((t) => t.name);

export function getToolMeta(name: string): AnyToolMeta | undefined {
  return TOOL_BY_NAME.get(name);
}

export { ADMIN_TOOLS, GRANTS_TOOLS, ME_READ_TOOLS, ME_WRITE_TOOLS, ORG_TOOLS, TEAM_TOOLS };
