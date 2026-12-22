import { Prisma, skillInvocationsSql, toolCallsSql } from '@ai-agents-observability/db';
import { getPrisma } from './db';
import { hideNested, holdBack, shownRows } from './small-groups';

/**
 * What to hide in tables that add the same calls up in different ways.
 *
 * On one page the calls appear by tool and by category, by server and by server and tool,
 * by skill and by skill and team. Each table alone can follow the small-group rule and two
 * of them together still give a hidden row away: a category minus its visible tools is the
 * hidden tool. So the choice is made once here, over all the tables, and every query of
 * them asks for it (`alsoHide` of `holdBack`).
 *
 * A key that is not in the plan is hidden. A reader who may see individuals needs no plan.
 */
export type HidingPlan = (table: string, ...key: (string | null)[]) => boolean;

const NOTHING: HidingPlan = () => false;
const keyOf = (parts: (string | null)[]) => JSON.stringify(parts);

const calledBy = (userIds: string[], since: Date) =>
  Prisma.sql`user_id = ANY(${userIds}::uuid[]) AND ts >= ${since}`;

/** Tables `tool` (agent, tool, category), `category`, and `mcp` (server, tool). */
export async function toolHidingPlan(
  userIds: string[],
  since: Date,
  canViewIndividuals: boolean,
): Promise<HidingPlan> {
  if (canViewIndividuals) {
    return NOTHING;
  }
  const items = await getPrisma().$queryRaw<
    {
      agent_type: string;
      mcp_server: string | null;
      mcp_tool: string | null;
      tool_category: string | null;
      tool_name: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT agent_type, tool_name, tool_category, mcp_server, mcp_tool,
           ARRAY_AGG(DISTINCT user_id::text) AS user_ids
    FROM ${toolCallsSql(Prisma.sql`${calledBy(userIds, since)} AND subagent_type IS NULL`)} c
    GROUP BY 1, 2, 3, 4, 5
    ORDER BY 1, 2, 3, 4, 5
  `);
  type Item = (typeof items)[number];
  const tables = {
    category: (i: Item) => keyOf([i.tool_category ?? 'other']),
    mcp: (i: Item) => (i.mcp_server ? keyOf([i.mcp_server, i.mcp_tool]) : null),
    tool: (i: Item) => keyOf([i.agent_type, i.tool_name, i.tool_category]),
  };
  return plan(items, tables);
}

/** Tables `server`, and `tool` (server, tool). */
export async function mcpHidingPlan(
  userIds: string[],
  since: Date,
  canViewIndividuals: boolean,
): Promise<HidingPlan> {
  if (canViewIndividuals) {
    return NOTHING;
  }
  const items = await getPrisma().$queryRaw<
    { mcp_server: string; mcp_tool: string | null; user_ids: string[] }[]
  >(Prisma.sql`
    SELECT mcp_server, mcp_tool, ARRAY_AGG(DISTINCT user_id::text) AS user_ids
    FROM ${toolCallsSql(Prisma.sql`${calledBy(userIds, since)} AND mcp_server IS NOT NULL`)} c
    GROUP BY 1, 2
    ORDER BY 1, 2
  `);
  type Item = (typeof items)[number];
  return plan(items, {
    server: (i: Item) => keyOf([i.mcp_server]),
    tool: (i: Item) => keyOf([i.mcp_server, i.mcp_tool]),
  });
}

/** Tables `skill` (kind, name), and `team` (kind, name, team id). */
export async function skillHidingPlan(
  userIds: string[],
  since: Date,
  canViewIndividuals: boolean,
): Promise<HidingPlan> {
  if (canViewIndividuals) {
    return NOTHING;
  }
  const cells = await getPrisma().$queryRaw<
    { kind: string; name: string; team_id: string | null; user_ids: string[] }[]
  >(Prisma.sql`
    SELECT CASE WHEN e.skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END AS kind,
           COALESCE(e.skill_name, e.slash_command)                         AS name,
           tm.team_id::text                                                AS team_id,
           ARRAY_AGG(DISTINCT e.user_id::text)                             AS user_ids
    FROM ${skillInvocationsSql(calledBy(userIds, since))} e
    LEFT JOIN team_members tm ON tm.user_id = e.user_id AND tm.left_at IS NULL
    GROUP BY 1, 2, 3
    ORDER BY 1, 2, 3
  `);
  const bySkill = Map.groupBy(cells, (c) => keyOf([c.kind, c.name]));
  const skills = shownRows(
    holdBack(
      [...bySkill].map(([key, list]) => ({ key, user_ids: list.flatMap((c) => c.user_ids) })),
      false,
      (r) => r.key,
      { name: (r) => r.key },
    ),
  );
  // Within a skill the teams are groups of people, next to the skill's own total.
  const teams = skills.flatMap((key) =>
    shownRows(
      holdBack(bySkill.get(key) ?? [], false, (c) => keyOf([c.kind, c.name, c.team_id]), {
        isRest: (c) => c.team_id === null,
        name: (c) => c.team_id ?? '',
        wholePeople: true,
      }),
    ),
  );
  const shown: Record<string, Set<string>> = { skill: new Set(skills), team: new Set(teams) };
  return (table, ...key) => !shown[table]?.has(keyOf(key));
}

function plan<I extends { user_ids: string[] }>(
  items: I[],
  tables: Record<string, (item: I) => string | null>,
): HidingPlan {
  const names = Object.keys(tables);
  const { groups } = hideNested(items, Object.values(tables));
  const shown = names.map((name, i) => {
    const keys = items.map((item) => tables[name]?.(item) ?? null).filter((k) => k !== null);
    return new Set(keys.filter((k) => !groups[i]?.has(k)));
  });
  return (table, ...key) => !shown[names.indexOf(table)]?.has(keyOf(key));
}
