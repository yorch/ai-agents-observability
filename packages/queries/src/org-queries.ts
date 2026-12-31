import {
  type $Enums,
  FAILING_CHECK_CONCLUSIONS,
  Prisma,
  skillInvocationsSql,
  toolCallsSql,
  toolFailedSql,
  toolOutcomeKnownSql,
} from '@ai-agents-observability/db';
import {
  ERROR_RATE_WINDOW_DAYS,
  estimateRoutingSavings,
  isCheapCategory,
  type ModelPolicySnapshot,
  parseBudgetThresholdParams,
  SPEND_SPIKE_BASELINE_DAYS,
  SPEND_SPIKE_WINDOW_DAYS,
  spendSpikeRange,
  TEAM_SPEND_SPIKE_BASELINE_DAYS,
  TEAM_SPEND_SPIKE_CRITICAL_SIGMA,
  TEAM_SPEND_SPIKE_MIN_BASELINE_DAYS,
  TEAM_SPEND_SPIKE_WARN_SIGMA,
  TEAM_SPEND_SPIKE_WINDOW_DAYS,
} from '@ai-agents-observability/schemas';
import { addNullable } from './attribution-coverage';
import { getPrisma } from './db';
import {
  type EffectivenessDistribution,
  type FrictionTrendBucket,
  MIN_BUCKET_SCORED,
  mapTrendRows,
} from './effectiveness-queries';
import { getHighErrorRate, toolOutcomesCte } from './error-rate';
import {
  callDayPlan,
  callsSince,
  holdDays,
  sessionDayPlan,
  trendDayName,
  utcDay,
} from './hidden-days';
import { getModelUsage, modelUsageSql, ORG_SESSIONS } from './model-usage';
import { prPeopleSql } from './pr-people';
import { searchTranscriptMatches } from './search-queries';
import { type FrictionBand, frictionBandWhere } from './sessions-queries';
import { mcpHidingPlan, skillHidingPlan, toolHidingPlan } from './shared-totals';
import {
  groupIsShown,
  groupItems,
  type Held,
  held,
  holdBack,
  isSmall,
  shownRows,
} from './small-groups';
import { getSpendSpike } from './spend-spike';
import { daysAgo } from './time';
import { labelToolRows, toolNamer } from './tool-usage';

export type OrgSummary = {
  activeUsers: number;
  cacheHitRate: number;
  sessionCount: number;
  teamCount: number;
  totalCostUsd: number;
  totalHours: number;
};

export type TeamCostRow = {
  costUsd: number;
  sessionCount: number;
  teamName: string;
  teamSlug: string;
  userCount: number;
};

export type RepoCostRow = {
  costUsd: number;
  repoName: string;
  repoOwner: string;
  sessionCount: number;
};

export type ModelCostRow = {
  costUsd: number;
  inputTokens: bigint;
  model: string;
  outputTokens: bigint;
  sessionCount: number;
};

export type DailyCostRow = {
  costUsd: number;
  day: Date;
};

export type OrgToolUsage = {
  callCount: number;
  toolName: string;
};

export type AnomalyRow = {
  kind: 'spend_spike' | 'error_spike' | 'team_spend_spike';
  label: string;
  message: string;
  severity: 'warn' | 'critical';
};

/** Users who have opted in to org sharing and had a session in the window. */
// Exported so the org-scoped surfaces built on top of this module (P13-004's
// skill/MCP quality panels) resolve visibility through the same policy check
// rather than re-deriving it and drifting.
export async function orgVisibleUserIds(since: Date): Promise<string[]> {
  const prisma = getPrisma();

  // All users with sessions in window who share with org
  const rows = await prisma.user.findMany({
    select: { id: true },
    where: {
      deactivatedAt: null,
      OR: [
        { visibilityPolicy: { shareMetadataWithOrg: true } },
        { visibilityPolicy: null }, // default = share
      ],
      sessions: { some: { startedAt: { gte: since } } },
    },
  });
  return rows.map((r) => r.id);
}

/**
 * Is this whole view about fewer than three developers? Then its totals are one or two
 * people's numbers, and the page, export or tool shows a notice in place of all of them.
 */
export async function orgViewIsHidden(
  since: Date,
  canViewIndividuals: boolean,
  until = new Date(),
): Promise<boolean> {
  if (canViewIndividuals) {
    return false;
  }
  const [row] = await getPrisma().$queryRaw<{ users: bigint }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT s.user_id) AS users
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${since} AND s.started_at < ${until} AND ${ORG_SESSIONS}
  `);
  return !groupIsShown(Number(row?.users ?? 0), false);
}

async function getOrgSummaryWindow(since: Date, until?: Date): Promise<OrgSummary> {
  const prisma = getPrisma();

  const untilFilter = until ? { lt: until } : {};
  const untilClause = until ? Prisma.sql`AND s.started_at < ${until}` : Prisma.sql``;

  const [teamCount, agg, [hoursRow], distinctUsers, [cacheRow]] = await Promise.all([
    prisma.team.count(),
    prisma.session.aggregate({
      _count: { sessionId: true },
      _sum: { totalCostUsd: true },
      where: {
        // The raw queries alongside this one are all guarded; without the same
        // filter here the org summary reports session counts, cost and active-user
        // counts over a wider population than the hours and cache stats beside them.
        runKind: 'INTERACTIVE',
        startedAt: { gte: since, ...untilFilter },
        user: {
          deactivatedAt: null,
          OR: [{ visibilityPolicy: { shareMetadataWithOrg: true } }, { visibilityPolicy: null }],
        },
      },
    }),
    prisma.$queryRaw<[{ total_seconds: number }]>(Prisma.sql`
      SELECT COALESCE(EXTRACT(EPOCH FROM SUM(s.ended_at - s.started_at)), 0) AS total_seconds
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        ${untilClause}
        AND u.deactivated_at IS NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
        AND s.ended_at IS NOT NULL
    `),
    prisma.session.groupBy({
      by: ['userId'],
      where: {
        // The raw queries alongside this one are all guarded; without the same
        // filter here the org summary reports session counts, cost and active-user
        // counts over a wider population than the hours and cache stats beside them.
        runKind: 'INTERACTIVE',
        startedAt: { gte: since, ...untilFilter },
        user: {
          deactivatedAt: null,
          OR: [{ visibilityPolicy: { shareMetadataWithOrg: true } }, { visibilityPolicy: null }],
        },
      },
    }),
    prisma.$queryRaw<[{ cache_read: bigint; input_tokens: bigint }]>(Prisma.sql`
      SELECT
        COALESCE(SUM(s.total_cache_read), 0)::bigint    AS cache_read,
        COALESCE(SUM(s.total_input_tokens), 0)::bigint  AS input_tokens
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        ${untilClause}
        AND u.deactivated_at IS NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
    `),
  ]);

  const cacheRead = Number(cacheRow?.cache_read ?? 0);
  const inputTokens = Number(cacheRow?.input_tokens ?? 0);
  const denom = inputTokens + cacheRead;
  const cacheHitRate = denom > 0 ? (cacheRead / denom) * 100 : 0;

  return {
    activeUsers: distinctUsers.length,
    cacheHitRate,
    sessionCount: agg._count.sessionId,
    teamCount,
    totalCostUsd: Number(agg._sum.totalCostUsd ?? 0),
    totalHours: Number(hoursRow?.total_seconds ?? 0) / 3600,
  };
}

export async function getOrgSummary(since: Date): Promise<OrgSummary> {
  return getOrgSummaryWindow(since);
}

// ── Cost rollups ─────────────────────────────────────────────────────────────
//
// All of them read `sessions` with the exact `since` cutoff, so a total and its parts
// add up. The `daily_*` continuous aggregates do not: they are bucketed by UTC day, so a
// `since` in the middle of a day takes that whole day in, and a session that crosses
// midnight counts once for each day.
//
// `canViewIndividuals` decides whether groups of fewer than three developers are shown;
// see small-groups.ts.
/** Teams are groups of people, and a row without a team is everybody who is in none. */
const TEAMS = {
  isRest: (r: { team_name: string | null }) => r.team_name === null,
  name: (r: { team_name: string | null }) => r.team_name ?? '',
  wholePeople: true,
};

/** A repo row without a repo is the work done outside one. */
const REPOS = {
  isRest: (r: { repo: string | null }) => r.repo === null,
  name: (r: { repo: string | null }) => r.repo ?? '',
};

export async function getCostByTeam(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<TeamCostRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      cost_usd: number;
      session_count: bigint;
      team_name: string | null;
      team_slug: string | null;
      user_count: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids,
      t.name                                         AS team_name,
      t.github_slug                                  AS team_slug,
      COUNT(DISTINCT s.user_id)                      AS user_count,
      COUNT(s.session_id)                            AS session_count,
      COALESCE(SUM(s.total_cost_usd), 0)             AS cost_usd
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    -- Outer joins: people without a team are part of the org total next to this table.
    LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
    LEFT JOIN teams t ON t.id = tm.team_id
    WHERE s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY t.id, t.name, t.github_slug
    ORDER BY cost_usd DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      costUsd: Number(r.cost_usd),
      sessionCount: Number(r.session_count),
      teamName: r.team_name ?? '',
      teamSlug: r.team_slug ?? '',
      userCount: Number(r.user_count),
    }),
    { ...TEAMS, limit: 20 },
  );
}

export async function getCostByRepo(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<RepoCostRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      cost_usd: number;
      github_name: string | null;
      github_owner: string | null;
      repo: string | null;
      session_count: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids,
      r.github_owner,
      r.github_name,
      r.github_owner || '/' || r.github_name         AS repo,
      COUNT(s.session_id)                            AS session_count,
      COALESCE(SUM(s.total_cost_usd), 0)             AS cost_usd
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    LEFT JOIN repos r ON r.id = s.repo_id
    WHERE s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY r.id, r.github_owner, r.github_name
    ORDER BY cost_usd DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      costUsd: Number(r.cost_usd),
      repoName: r.github_name ?? '',
      repoOwner: r.github_owner ?? '',
      sessionCount: Number(r.session_count),
    }),
    { ...REPOS, limit: 20 },
  );
}

export async function getCostByModel(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<ModelCostRow>> {
  const rows = await getModelUsage(ORG_SESSIONS, since);
  return holdBack(
    rows.map((r) => ({ ...r, user_ids: r.userIds })),
    canViewIndividuals,
    (r) => ({
      costUsd: r.costUsd,
      inputTokens: BigInt(r.inputTokens),
      model: r.model,
      outputTokens: BigInt(r.outputTokens),
      sessionCount: r.sessionCount,
    }),
    { name: (r) => r.model, worth: (r) => r.costUsd },
  );
}

// ── Model cost detail + routing breakdown ────────────────────────────────────

export type OrgModelDetailRow = {
  cacheCreationTokens: number;
  cacheEfficiency: number;
  cacheReadTokens: number;
  inputTokens: number;
  model: string;
  outputTokens: number;
  sessionCount: number;
  totalCostUsd: number;
};

export async function getOrgModelDetail(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<OrgModelDetailRow>> {
  const rows = await getModelUsage(ORG_SESSIONS, since);
  return holdBack(
    rows.map((r) => ({ ...r, user_ids: r.userIds })),
    canViewIndividuals,
    (r) => {
      const denom = r.inputTokens + r.cacheReadTokens;
      return {
        cacheCreationTokens: r.cacheCreationTokens,
        cacheEfficiency: denom > 0 ? r.cacheReadTokens / denom : 0,
        cacheReadTokens: r.cacheReadTokens,
        inputTokens: r.inputTokens,
        model: r.model,
        outputTokens: r.outputTokens,
        sessionCount: r.sessionCount,
        totalCostUsd: r.costUsd,
      };
    },
    { name: (r) => r.model, worth: (r) => r.costUsd },
  );
}

/**
 * ── The routing redistribution (P14-005) ─────────────────────────────────────
 *
 * Defined once here; `getRoutingSpendByTeam` below, `getTeamRoutingBreakdown`
 * (team-queries.ts), `getUserModelRouting` (insights-queries.ts),
 * `getRoutingActuals` (projection-queries.ts) and the `routing_waste` evaluator
 * (apps/ingest/src/jobs/evaluate-alerts.ts) all ask the same question and must
 * answer it the same way.
 *
 * **The question.** "How much did model M cost on tool category C?" — the input
 * to every routing recommendation, because a downgrade claim is "this work did
 * not need that model".
 *
 * **Why the obvious query was dead.** Until this task all six sites read
 * `SUM(cost_usd)` over rows matching
 * `event_type = 'PostToolUse' AND model IS NOT NULL AND tool_category IS NOT NULL`.
 * `events.model` is written only from an event's `llm` block
 * (apps/ingest/src/lib/insert-events.ts) and every producer attaches that block
 * to a **`Stop`** event, so `model IS NOT NULL` matched **zero** tool rows in
 * real telemetry — the cost column was not even the binding constraint. Every
 * number these surfaces have ever shown came from `packages/db/src/seed.ts`,
 * which fabricated a model on `PostToolUse` rows that production never writes.
 *
 * **The fix is a redistribution, not a filter tweak.** Three columns, three
 * places:
 *
 * - **model** comes from the issuing turn's `Stop` row, reached through
 *   `parent_event_id` (P14-003). That is the row that *chose* the model, which
 *   is exactly what a routing claim is about.
 * - **cost** comes from `attributed_cost_usd` on the tool row — the issuing
 *   turn's cost split across the calls it made (P14-004).
 * - **tool_category** stays on the tool row, where P14-002 writes a real value.
 *
 * **Why the issuing-turn share and not the downstream lens.** P14-004 stores two
 * readings of the same dollars. `downstream_cost_usd` is the *next* turn's
 * input-side cost, priced with the *next* turn's model — attributing it to this
 * turn's model would answer a different question with the wrong model's rates.
 * "A premium model was used for cheap retrieval work" is a claim about the turn
 * that issued the call, so the issuing-turn share is the only lens that supports
 * it. The two are never summed (see apps/web/test/cost-attribution-surfaces.test.ts).
 *
 * **NULL is not zero.** The sum is taken bare — no `COALESCE(..., 0)` — so a
 * window whose events carry no turn linkage returns null and the surface renders
 * a dash beside a `CostAttributionNote` coverage line, rather than a confident
 * `$0.00`.
 *
 * **Window boundary.** Both sides of the join are bounded by `since` so
 * Postgres can prune chunks on the hypertable. A turn whose `Stop` landed just
 * before the window while its tools landed just inside is therefore not
 * attributed — a sub-minute edge on a windowed aggregate, and the alternative is
 * an unbounded index probe into every chunk of the table.
 */
export type OrgModelRoutingRow = {
  // Routing policy is per-agent: the same model id can appear under several
  // agents at independent rates, and one agent's price ratio must never be
  // applied to another's models (P10-001). Read off the issuing turn together
  // with the model, so the pair is always priced from one table.
  agentType: string;
  /** NULL = these calls carry no turn linkage. Never a stand-in for $0.00. */
  attributedCostUsd: number | null;
  callCount: number;
  model: string;
  toolCategory: string;
};

/** `developers`: how many people are behind the row, for the small-group rule on claims. */
export type OrgRoutingRow = OrgModelRoutingRow & { developers: number };

/** The raw shape all four web routing reads share. Cost crosses as text — see below. */
type RoutingRawRow = {
  agent_type: string;
  attributed_cost_usd: string | null;
  call_count: bigint;
  model: string;
  tool_category: string;
};

/**
 * `NUMERIC(12,6)` crosses as text and is parsed here rather than being handed to
 * the driver as a float: a bare `SUM(numeric)` comes back as a Decimal through
 * Prisma's raw path, and the `::text` cast keeps one explicit conversion at the
 * boundary — the same idiom `getToolPerf` uses for these columns.
 */
function toRoutingRow(r: RoutingRawRow): OrgModelRoutingRow {
  return {
    agentType: r.agent_type,
    attributedCostUsd: r.attributed_cost_usd != null ? Number(r.attributed_cost_usd) : null,
    callCount: Number(r.call_count),
    model: r.model,
    toolCategory: r.tool_category,
  };
}

export async function getOrgModelRoutingBreakdown(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<OrgRoutingRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<(RoutingRawRow & { user_ids: string[] })[]>(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT tool.user_id::text) AS user_ids,
      turn.agent_type,
      turn.model,
      tool.tool_category,
      COUNT(*)                             AS call_count,
      SUM(tool.attributed_cost_usd)::text  AS attributed_cost_usd
    FROM interactive_events tool
    JOIN interactive_events turn
      ON turn.session_id  = tool.session_id
     AND turn.event_id    = tool.parent_event_id
     AND turn.ts         >= ${since}
     AND turn.event_type  = 'Stop'
     AND turn.model IS NOT NULL
    WHERE tool.user_id IN (${uuids})
      AND tool.ts >= ${since}
      AND tool.event_type = 'PostToolUse'
      AND tool.tool_category IS NOT NULL
    GROUP BY turn.agent_type, turn.model, tool.tool_category
    ORDER BY SUM(tool.attributed_cost_usd) DESC NULLS LAST
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({ ...toRoutingRow(r), developers: r.user_ids.length }),
    { name: (r) => `${r.model} / ${r.tool_category}` },
  );
}

export type RoutingTeamRow = {
  /** Downgradeable-model spend on retrieval categories. NULL = no turn linkage. */
  premiumRetrievalUsd: number | null;
  /** All attributed spend on those models (context/denominator). */
  premiumTotalUsd: number | null;
  teamName: string;
  teamSlug: string;
};

/** One (team, agent, model, category) cell — aggregated against policy in TS. */
type TeamRoutingCell = {
  agent_type: string;
  attributed_cost_usd: string | null;
  model: string;
  /** Null for people without a team. */
  team_name: string | null;
  team_slug: string | null;
  tool_category: string;
  user_ids: string[];
};

/**
 * Team-level breakdown of downgradeable-model spend on retrieval-only tool
 * categories — an accountability surface pairing the org-wide `routing_waste`
 * alert with "who". Observe-only: this never changes model selection, it only
 * surfaces spend for leads to act on (DESIGN_DOC §10.3a). Same teams →
 * team_members → users → visibility_policies join as getCostByTeam, scoped to
 * `share_metadata_with_org` like every other org aggregate. Team-level only
 * (no per-developer rows) to keep this an aggregate accountability view rather
 * than individual exposure.
 *
 * "Premium" is no longer a SQL literal. The query returns per-(agent, model,
 * category) cells and the caller's per-agent policy decides which models are
 * downgradeable, so this cannot drift from the recommendations and works for
 * every agent rather than only Anthropic's (P10-001/P10-002).
 *
 * The model and the cost come from the redistribution documented on
 * `getOrgModelRoutingBreakdown` above: the model off the issuing turn's `Stop`
 * row, the dollars off `attributed_cost_usd` on the tool row. Visibility is
 * scoped by the `users`/`visibility_policies` join rather than by a caller-
 * supplied id list — that is this query's own explicit population, and it is
 * applied to the tool scan, which is where the user lives.
 */
export async function getRoutingSpendByTeam(
  since: Date,
  policies: Map<string, ModelPolicySnapshot>,
  canViewIndividuals: boolean,
): Promise<Held<RoutingTeamRow>> {
  const cells = await getPrisma().$queryRaw<TeamRoutingCell[]>(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT tool.user_id::text) AS user_ids,
      t.name                                AS team_name,
      t.github_slug                         AS team_slug,
      turn.agent_type,
      turn.model,
      tool.tool_category,
      SUM(tool.attributed_cost_usd)::text   AS attributed_cost_usd
    FROM interactive_events tool
    JOIN users u ON u.id = tool.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    -- Outer joins, as in getCostByTeam: the same spend is on the page by model.
    LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
    LEFT JOIN teams t ON t.id = tm.team_id
    JOIN interactive_events turn
      ON turn.session_id  = tool.session_id
     AND turn.event_id    = tool.parent_event_id
     AND turn.ts         >= ${since}
     AND turn.event_type  = 'Stop'
     AND turn.model IS NOT NULL
    WHERE tool.ts >= ${since}
      AND tool.event_type = 'PostToolUse'
      AND tool.tool_category IS NOT NULL
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY t.id, t.name, t.github_slug, turn.agent_type, turn.model, tool.tool_category
  `);

  const byTeam = new Map<string | null, RoutingTeamRow & { user_ids: string[] }>();
  for (const cell of cells) {
    const policy = policies.get(cell.agent_type);
    if (!policy) {
      continue;
    }
    // Downgradeable = this agent's policy can name a strictly cheaper tier for
    // the model. That is the same test the recommendations use.
    if (estimateRoutingSavings(policy, cell.model) === null) {
      continue;
    }
    const row = byTeam.get(cell.team_slug) ?? {
      premiumRetrievalUsd: null,
      premiumTotalUsd: null,
      teamName: cell.team_name ?? '',
      teamSlug: cell.team_slug ?? '',
      user_ids: [],
    };
    row.user_ids.push(...(cell.user_ids ?? []));
    // `addNullable`, not `+`: an unattributed cell must leave the running total
    // null rather than silently contributing a zero.
    const cost = cell.attributed_cost_usd != null ? Number(cell.attributed_cost_usd) : null;
    row.premiumTotalUsd = addNullable(row.premiumTotalUsd, cost);
    if (isCheapCategory(policy, cell.tool_category)) {
      row.premiumRetrievalUsd = addNullable(row.premiumRetrievalUsd, cost);
    }
    byTeam.set(cell.team_slug, row);
  }

  // A team whose retrieval calls carry no attribution has nothing to say on an
  // accountability table about dollars, so it is omitted rather than listed at
  // "—". The page's coverage note is what explains an unexpectedly short table.
  const rows = [...byTeam.values()].sort(
    (a, b) => (b.premiumRetrievalUsd ?? 0) - (a.premiumRetrievalUsd ?? 0),
  );
  return holdBack(rows, canViewIndividuals, ({ user_ids: _users, ...row }) => row, {
    isRest: (r) => r.teamSlug === '' || (r.premiumRetrievalUsd ?? 0) <= 0,
    limit: 20,
    name: (r) => r.teamName,
    wholePeople: true,
  });
}

/**
 * Org-wide friction percentiles + shape mix for the trailing window. The
 * `share_metadata_with_org` visibility filter is part of the query (not a
 * post-fetch filter), matching the other org-queries: a member who hasn't shared
 * metadata with the org never contributes to the aggregate. Null friction scores
 * are excluded (never counted as 0). Returns the shared EffectivenessDistribution
 * shape, with friction null below `MIN_BUCKET_SCORED` scored sessions.
 */
export async function getOrgEffectiveness(
  since: Date,
  canViewIndividuals: boolean,
): Promise<EffectivenessDistribution & { shapes: Held<string> }> {
  const prisma = getPrisma();
  const [pctRows, shapeRows] = await Promise.all([
    prisma.$queryRaw<
      { count: bigint; p25: number | null; p50: number | null; p75: number | null; users: bigint }[]
    >(Prisma.sql`
      SELECT
        PERCENTILE_CONT(0.25) WITHIN GROUP (ORDER BY s.friction_score) AS p25,
        PERCENTILE_CONT(0.5)  WITHIN GROUP (ORDER BY s.friction_score) AS p50,
        PERCENTILE_CONT(0.75) WITHIN GROUP (ORDER BY s.friction_score) AS p75,
        COUNT(s.friction_score)                                        AS count,
        COUNT(DISTINCT s.user_id)                                      AS users
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        AND s.friction_score IS NOT NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
    `),
    prisma.$queryRaw<{ count: bigint; shape_label: string; user_ids: string[] }[]>(Prisma.sql`
      SELECT s.shape_label, COUNT(*) AS count, ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        AND s.shape_label IS NOT NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY s.shape_label
    `),
  ]);

  const pct = pctRows[0];
  const scoredSessions = pct ? Number(pct.count) : 0;
  const friction =
    pct &&
    pct.p50 !== null &&
    scoredSessions >= MIN_BUCKET_SCORED &&
    groupIsShown(Number(pct.users), canViewIndividuals)
      ? { p25: pct.p25 ?? 0, p50: pct.p50, p75: pct.p75 ?? 0 }
      : null;

  // Integer counts (NOT proportions) — ShapeDistributionChart renders counts and
  // derives proportions itself; feeding proportions broke its tooltip (showed 0.33).
  const shapeMix: Record<string, number> = {};
  const shapes = holdBack(shapeRows, canViewIndividuals, (row) => row, {
    name: (row) => row.shape_label,
  });
  for (const r of shownRows(shapes)) {
    shapeMix[r.shape_label] = Number(r.count);
  }

  const labels = held(Object.keys(shapeMix), shapes.hidden);
  return { friction, scoredSessions, shapeMix, shapes: labels };
}

export type AgentComparisonRow = {
  agentType: string;
  /** Null whenever `totalCostUsd` is — see the note on that field. */
  avgCostUsd: number | null;
  medianFriction: number | null;
  /**
   * User prompts submitted (`UserPromptSubmit`), accumulated per session as
   * `user_message_count`. The one cross-agent unit of work that does not depend
   * on usage capture, and the unit a request-billed agent is denominated in —
   * GitHub bills Copilot's legacy annual plans one premium request per prompt,
   * with the agent's own autonomous tool calls inside it costing nothing extra.
   */
  prompts: number;
  sessions: number;
  toolErrorRate: number | null;
  /**
   * Null means UNKNOWN, not $0.00 (P14-015), and the two must not render alike.
   * An agent whose adapter captures no token usage — Copilot CLI is the live
   * case, per P14-007 — accumulates `total_cost_usd = 0` for every session, and
   * printing that as "$0.00" beside another agent's genuinely measured spend
   * claims Copilot is free. It is not; we simply cannot see what it cost.
   */
  totalCostUsd: number | null;
  totalTokens: number;
};

/**
 * Side-by-side comparison of the agent products in use (`agent_type`: Claude Code,
 * opencode, Codex, …) on cost efficiency and outcome quality. Same
 * `share_metadata_with_org` visibility filter as the other org aggregates. Median
 * friction / tool-error-rate are null when there's no scored session / no tool call
 * whose outcome the agent reported.
 */
export async function getAgentTypeComparison(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<AgentComparisonRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      agent_type: string;
      input_tokens: bigint;
      median_friction: number | null;
      output_tokens: bigint;
      prompts: bigint;
      sessions: bigint;
      known_calls: bigint | null;
      tool_errors: bigint | null;
      total_cost: number | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH ${toolOutcomesCte('agent_type', since)}
    SELECT s.agent_type,
           ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids,
      COUNT(*)                                                       AS sessions,
           COALESCE(SUM(s.total_cost_usd), 0)                             AS total_cost,
           PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY s.friction_score)  AS median_friction,
           MAX(o.known_calls)                                             AS known_calls,
           MAX(o.failed_calls)                                            AS tool_errors,
           COALESCE(SUM(s.user_message_count), 0)::bigint                         AS prompts,
           COALESCE(SUM(s.total_input_tokens), 0)::bigint                         AS input_tokens,
           COALESCE(SUM(s.total_output_tokens), 0)::bigint                        AS output_tokens
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    LEFT JOIN outcomes o ON o.key = s.agent_type::text
    WHERE s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY s.agent_type
    ORDER BY total_cost DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => {
      const sessions = Number(r.sessions);
      const known = Number(r.known_calls ?? 0);
      const totalCost = Number(r.total_cost ?? 0);
      const totalTokens = Number(r.input_tokens) + Number(r.output_tokens);
      // P14-015. Cost is computed from token counts, so an agent that reported no
      // tokens at all across the window reported nothing cost could be derived
      // from — its zero is the absence of a measurement, not a measurement of
      // zero. Keyed on the data, never on an agent name: any adapter with a
      // capture gap gets the same treatment, and the day one starts reporting
      // usage its cost appears with no change here.
      const measured = totalTokens > 0 || totalCost > 0;
      return {
        agentType: r.agent_type,
        avgCostUsd: measured && sessions > 0 ? totalCost / sessions : null,
        medianFriction: r.median_friction != null ? Number(r.median_friction) : null,
        prompts: Number(r.prompts),
        sessions,
        toolErrorRate: known > 0 ? Number(r.tool_errors ?? 0) / known : null,
        totalCostUsd: measured ? totalCost : null,
        totalTokens,
      };
    },
    { name: (r) => r.agent_type },
  );
}

/**
 * Org-wide weekly median-friction trend. Same `share_metadata_with_org` visibility
 * filter and small-n bucket suppression as getOrgEffectiveness, but bucketed by
 * week so the org can see whether friction is trending down over time.
 */
export async function getOrgFrictionTrend(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<FrictionTrendBucket>> {
  const rows = await getPrisma().$queryRaw<
    { median: number | null; scored: bigint; user_ids: string[]; week: Date }[]
  >(Prisma.sql`
    SELECT date_trunc('week', s.started_at) AS week,
           PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY s.friction_score) AS median,
           COUNT(s.friction_score) AS scored,
           ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${since}
      AND s.friction_score IS NOT NULL
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY date_trunc('week', s.started_at)
    HAVING COUNT(s.friction_score) >= ${MIN_BUCKET_SCORED}
    ORDER BY week ASC
  `);
  const weeks = holdBack(rows, canViewIndividuals, (r) => r);
  return held(mapTrendRows(shownRows(weeks)), weeks.hidden);
}

/**
 * Cost per week. For a viewer of totals it is what the shown days add up to, and `hidden` names
 * the days that are not in it: a whole week next to its days gives the hidden ones away.
 */
export async function getWeeklyCostTrend(
  canViewIndividuals: boolean,
  weeks = 12,
): Promise<Held<DailyCostRow>> {
  const start = daysAgo(weeks * 7);
  const since = canViewIndividuals ? start : utcDay(start);
  const [plan, rows] = await Promise.all([
    sessionDayPlan(canViewIndividuals),
    getPrisma().$queryRaw<{ cost_usd: number; day: Date; week: Date }[]>(Prisma.sql`
      SELECT
        date_trunc('week', s.started_at)               AS week,
        date_trunc('day', s.started_at)                AS day,
        COALESCE(SUM(s.total_cost_usd), 0)             AS cost_usd
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY 1, 2
      ORDER BY day ASC
    `),
  ]);
  const days = holdDays(rows, plan, (r) => r);
  const byWeek = groupItems(shownRows(days), (r) => r.week.toISOString());
  return held(
    [...byWeek].map(([week, list]) => ({
      costUsd: list.reduce((sum, r) => sum + Number(r.cost_usd), 0),
      day: new Date(week),
    })),
    days.hidden,
  );
}

// ── Spend forecasting (Tier 2) ────────────────────────────────────────────────
// Run-rate projection of agent spend. Weekly cost bars already show the past; a
// forecast turns that into a forward-looking budget number finance can plan on.
// Both spends are visibility-scoped like every other org aggregate. Projections
// are computed by the caller from these raw sums + the calendar, so the query
// stays a plain windowed SUM and the "days elapsed" math is testable in the page.

/** Null: fewer than three developers spent it, and the reader may not see individuals. */
export type SpendForecast = {
  last7Spend: number | null;
  last7Users: number;
  mtdSpend: number | null;
  mtdUsers: number;
};

export async function getSpendForecast(
  monthStart: Date,
  last7Start: Date,
  canViewIndividuals: boolean,
): Promise<SpendForecast> {
  const rows = await getPrisma().$queryRaw<
    { last7_spend: number; last7_users: bigint; mtd_spend: number; mtd_users: bigint }[]
  >(Prisma.sql`
    SELECT
      COALESCE(SUM(s.total_cost_usd) FILTER (WHERE s.started_at >= ${monthStart}), 0)  AS mtd_spend,
      COALESCE(SUM(s.total_cost_usd) FILTER (WHERE s.started_at >= ${last7Start}), 0)  AS last7_spend,
      COUNT(DISTINCT s.user_id) FILTER (WHERE s.started_at >= ${monthStart})           AS mtd_users,
      COUNT(DISTINCT s.user_id) FILTER (WHERE s.started_at >= ${last7Start})           AS last7_users
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    -- The ::timestamptz casts are load-bearing. Postgres resolves LEAST() over
    -- two *unknown* parameters to text, and the driver adapter sends parameters
    -- untyped, so without them this reads "timestamptz >= text" and fails with
    -- 42883 on every request. The bare comparisons above need no cast: there the
    -- column supplies the type. Wrapping a parameter in LEAST() removes it.
    WHERE s.started_at >= LEAST(${monthStart}::timestamptz, ${last7Start}::timestamptz)
      AND COALESCE(vp.share_metadata_with_org, true) = true
  `);
  const r = rows[0];
  const shown = (users: bigint | undefined) => groupIsShown(Number(users ?? 0), canViewIndividuals);
  return {
    last7Spend: shown(r?.last7_users) ? Number(r?.last7_spend ?? 0) : null,
    last7Users: Number(r?.last7_users ?? 0),
    mtdSpend: shown(r?.mtd_users) ? Number(r?.mtd_spend ?? 0) : null,
    mtdUsers: Number(r?.mtd_users ?? 0),
  };
}

export type TeamSpendForecastRow = {
  developers: number;
  last7Spend: number;
  teamName: string;
  teamSlug: string;
};

// Per-team trailing-7d spend — the basis for each team's forward run-rate, so a
// team trending hot is visible before the invoice. Same team/visibility joins as
// getCostByTeam so the two views never disagree on who's included.
export async function getTeamSpendForecast(
  last7Start: Date,
  canViewIndividuals: boolean,
): Promise<Held<TeamSpendForecastRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      last7_spend: number;
      team_name: string | null;
      team_slug: string | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids,
      t.name                                         AS team_name,
      t.github_slug                                  AS team_slug,
      COALESCE(SUM(s.total_cost_usd), 0)             AS last7_spend
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    -- Outer joins: people without a team are part of the org total next to this table.
    LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
    LEFT JOIN teams t ON t.id = tm.team_id
    WHERE s.started_at >= ${last7Start}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY t.id, t.name, t.github_slug
    ORDER BY last7_spend DESC
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      developers: r.user_ids.length,
      last7Spend: Number(r.last7_spend),
      teamName: r.team_name ?? '',
      teamSlug: r.team_slug ?? '',
    }),
    {
      ...TEAMS,
      // A team that cost nothing has no run rate to list.
      isRest: (r) => r.team_name === null || Number(r.last7_spend) <= 0,
      limit: 20,
    },
  );
}

// The active budget for the forecast to measure against, if an admin configured a
// budget_threshold alert rule. Returns null when no enabled rule has a valid
// positive budget — the forecast then simply shows no budget line.
export async function getActiveBudget(): Promise<{ budgetUsd: number; windowDays: number } | null> {
  const rule = await getPrisma().alertRule.findFirst({
    where: { enabled: true, ruleType: 'budget_threshold' },
  });
  if (!rule) {
    return null;
  }
  const parsed = parseBudgetThresholdParams(rule.params);
  return parsed ? { budgetUsd: parsed.budgetUsd, windowDays: parsed.windowDays } : null;
}

export async function getOrgTopTools(
  since: Date,
  canViewIndividuals: boolean,
  limit = 10,
): Promise<Held<OrgToolUsage>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  // One row per call, as on /me and /team: `daily_tool_usage` counts events.
  const rows = await getPrisma().$queryRaw<
    { agent_type: string; call_count: bigint; tool_name: string; user_ids: string[] }[]
  >(Prisma.sql`
    SELECT agent_type, tool_name, SUM(calls)::bigint AS call_count,
           ARRAY_AGG(user_id::text) AS user_ids
    FROM (
      -- Per developer first: a DISTINCT list over every call sorts all of them again.
      SELECT agent_type, tool_name, user_id, COUNT(*) AS calls
      FROM ${toolCallsSql(Prisma.sql`user_id = ANY(${userIds}::uuid[]) AND ts >= ${since}`)} c
      GROUP BY agent_type, tool_name, user_id
    ) per_developer
    GROUP BY agent_type, tool_name
    ORDER BY call_count DESC, tool_name
  `);
  const isHidden = await toolHidingPlan(userIds, since, canViewIndividuals);
  const tools = holdBack(rows, canViewIndividuals, (r) => r, {
    // What the Tools page hides, or the two pages together give it away.
    alsoHide: (r) => isHidden('name', r.agent_type, r.tool_name),
    limit,
    name: toolNamer(rows),
    worth: (r) => Number(r.call_count),
  });
  return held(labelToolRows(shownRows(tools)), tools.hidden);
}

// ── Tool / skill / MCP analytics ──────────────────────────────────────────────

export type ToolStatRow = {
  /**
   * P14-004. Two lenses on the same dollars, never a total:
   * `attributedCostUsd` is the issuing turn's share, `downstreamCostUsd` is the
   * input-side inflation this tool's output caused on the following turn.
   * NULL means the events had no turn linkage — not $0.00. Pair with
   * `getAttributionCoverage` wherever they are shown.
   */
  /**
   * Raw `agent_type` enum value (render via `agentDisplayName`). Optional because
   * the team producer still folds the agent into `toolName`.
   */
  agentType?: string | undefined;
  attributedCostUsd: number | null;
  avgDurationMs: number | null;
  callCount: number;
  category: string;
  denyCount: number;
  denyRate: number;
  distinctUsers: number;
  downstreamCostUsd: number | null;
  /** Bare tool name; the agent is carried separately in `agentType`. */
  toolName: string;
};

export type CategoryStatRow = {
  callCount: number;
  category: string;
  denyCount: number;
};

/** Adds the calls that reported a duration and their sum: a per-call mean needs both. */
export type TimedCategoryStatRow = CategoryStatRow & {
  timedCallCount: number;
  totalDurationMs: number;
};

export type McpServerRow = {
  callCount: number;
  distinctUsers: number;
  mcpServer: string;
  mcpTool: string | null;
};

export type SkillRow = {
  /** P14-004 — see ToolStatRow. Not additive with `downstreamCostUsd`. */
  attributedCostUsd: number | null;
  /**
   * The pre-P14-004 proxy: the mean `sessions.total_cost_usd` of sessions that
   * happened to invoke this skill, credited entirely to it. Kept beside the real
   * number rather than replaced, because retiring it silently would change what
   * an existing column means without telling anyone.
   */
  avgSessionCostUsd: number | null;
  callCount: number;
  distinctUsers: number;
  downstreamCostUsd: number | null;
  kind: 'skill' | 'slash';
  name: string;
};

export type TeamSkillRow = {
  callCount: number;
  distinctUsers: number;
  kind: 'skill' | 'slash';
  name: string;
  teamName: string;
};

export type SkillAdoptionRow = {
  name: string;
  newUsers: number;
  recentUsers: number;
  returningUsers: number;
};

export type OrgSkillSequenceRow = {
  fromSkill: string;
  toSkill: string;
  transitionCount: number;
};

export type SkillRoiRow = {
  ciStatus: string;
  sessionCount: number;
  skillName: string;
};

export type DailyToolVolumeRow = {
  callCount: number;
  day: Date;
  denyCount: number;
  distinctUsers: number;
};

export async function getToolStats(
  since: Date,
  canViewIndividuals: boolean,
  limit = 20,
): Promise<Held<ToolStatRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await toolHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      agent_type: string;
      attributed_cost_usd: string | null;
      avg_duration_ms: number | null;
      call_count: bigint;
      deny_count: bigint;
      distinct_users: bigint;
      downstream_cost_usd: string | null;
      tool_category: string | null;
      tool_name: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      agent_type,
      tool_name,
      tool_category,
      COUNT(*)                                          AS call_count,
      COUNT(*) FILTER (WHERE tool_was_denied = true)    AS deny_count,
      AVG(tool_duration_ms)                             AS avg_duration_ms,
      COUNT(DISTINCT user_id)                           AS distinct_users,
      -- P14-004. Bare SUMs, deliberately not added together: they are two
      -- readings of the same dollars. SUM over all-NULL is NULL, which is what
      -- lets the UI say "not attributed" instead of "$0.00".
      SUM(attributed_cost_usd)::text                    AS attributed_cost_usd,
      SUM(downstream_cost_usd)::text                    AS downstream_cost_usd
    FROM ${toolCallsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      -- Sub-agent spawns (PostToolUse rows carrying subagent_type) are counted
      -- by getOrgSubagentStats, not here. No adapter has ever emitted a
      -- 'agent' tool_category (only 'mcp'/'builtin'), so filtering on it did
      -- not exclude spawns and — because tool_category can be NULL — silently
      -- dropped every row with no category at all. subagent_type IS NULL is
      -- NULL-safe and keeps NULL-category rows in the result.
      AND subagent_type IS NULL
    `)} c
    GROUP BY agent_type, tool_name, tool_category
    ORDER BY call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      agentType: r.agent_type,
      attributedCostUsd: r.attributed_cost_usd != null ? Number(r.attributed_cost_usd) : null,
      avgDurationMs: r.avg_duration_ms !== null ? Math.round(Number(r.avg_duration_ms)) : null,
      callCount: Number(r.call_count),
      category: r.tool_category ?? 'other',
      denyCount: Number(r.deny_count),
      denyRate: Number(r.call_count) > 0 ? Number(r.deny_count) / Number(r.call_count) : 0,
      distinctUsers: Number(r.distinct_users),
      downstreamCostUsd: r.downstream_cost_usd != null ? Number(r.downstream_cost_usd) : null,
      toolName: r.tool_name,
    }),
    {
      alsoHide: (r) => isHidden('tool', r.agent_type, r.tool_name, r.tool_category),
      limit,
      name: toolNamer(rows),
      worth: (r) => Number(r.call_count),
    },
  );
}

/**
 * Distinct (agent, tool) pairs over the whole window, with no LIMIT - the Top
 * tools table is capped, so counting its rows understates this. Same
 * definition as `getTeamUniqueToolCount`.
 */
export async function getOrgUniqueToolCount(since: Date): Promise<number> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return 0;
  }
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const [row] = await getPrisma().$queryRaw<[{ unique_tools: bigint }]>(Prisma.sql`
    SELECT COUNT(DISTINCT (agent_type, tool_name)) AS unique_tools
    FROM ${toolCallsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      AND subagent_type IS NULL
    `)} c
  `);
  return Number(row?.unique_tools ?? 0);
}

/** Distinct users who invoked any skill or slash command in the window. */
export async function getOrgSkillAdopterCount(since: Date): Promise<number> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return 0;
  }
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const [row] = await getPrisma().$queryRaw<[{ adopters: bigint }]>(Prisma.sql`
    SELECT COUNT(DISTINCT user_id) AS adopters
    FROM interactive_events
    WHERE user_id IN (${uuids})
      AND ts >= ${since}
      AND (skill_name IS NOT NULL OR slash_command IS NOT NULL)
  `);
  return Number(row?.adopters ?? 0);
}

export async function getToolCategoryBreakdown(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<TimedCategoryStatRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await toolHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      call_count: bigint;
      category: string;
      deny_count: bigint;
      timed_call_count: bigint;
      total_duration_ms: string | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      COALESCE(tool_category, 'other')                  AS category,
      COUNT(*)                                          AS call_count,
      COUNT(*) FILTER (WHERE tool_was_denied = true)    AS deny_count,
      COUNT(tool_duration_ms)                           AS timed_call_count,
      SUM(tool_duration_ms)::text                       AS total_duration_ms
    FROM ${toolCallsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      -- Same population as getToolStats / getOrgUniqueToolCount, so the
      -- headline totals reconcile with the tool table.
      -- See getToolStats above: subagent_type IS NULL excludes sub-agent
      -- spawns without dropping NULL-category rows.
      AND subagent_type IS NULL
    `)} c
    GROUP BY COALESCE(tool_category, 'other')
    ORDER BY call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      callCount: Number(r.call_count),
      category: r.category,
      denyCount: Number(r.deny_count),
      timedCallCount: Number(r.timed_call_count),
      totalDurationMs: Number(r.total_duration_ms ?? 0),
    }),
    {
      alsoHide: (r) => isHidden('category', r.category),
      name: (r) => r.category,
      worth: (r) => Number(r.call_count),
    },
  );
}

export async function getMcpServerUsage(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<McpServerRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await toolHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      call_count: bigint;
      distinct_users: bigint;
      mcp_server: string;
      mcp_tool: string | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      mcp_server,
      mcp_tool,
      COUNT(*)                AS call_count,
      COUNT(DISTINCT user_id) AS distinct_users
    FROM ${toolCallsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      AND mcp_server IS NOT NULL
    `)} c
    GROUP BY mcp_server, mcp_tool
    ORDER BY call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      callCount: Number(r.call_count),
      distinctUsers: Number(r.distinct_users),
      mcpServer: r.mcp_server,
      mcpTool: r.mcp_tool,
    }),
    {
      alsoHide: (r) => isHidden('mcp', r.mcp_server, r.mcp_tool),
      limit: 30,
      name: (r) => [r.mcp_server, r.mcp_tool].filter(Boolean).join('/'),
      worth: (r) => Number(r.call_count),
    },
  );
}

export type McpServerDetailRow = {
  /**
   * P14-004. This replaces a `SUM(events.cost_usd)` over tool events, which was
   * non-NULL only because the seed fabricated it — a tool event carries no
   * tokens and is priced at nothing. Two lenses, never a total; NULL means no
   * turn linkage, not $0.00.
   */
  attributedCostUsd: number | null;
  avgDurationMs: number | null;
  callCount: number;
  denyCount: number;
  distinctUsers: number;
  downstreamCostUsd: number | null;
  errorCount: number;
  /** Calls whose outcome the agent reported: the denominator of an error rate. */
  knownCount: number;
  mcpServer: string;
  mcpTool: string | null;
  p95DurationMs: number | null;
  serverDistinctUsers: number;
};

export async function getMcpServerDetails(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<McpServerDetailRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await mcpHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      attributed_cost_usd: string | null;
      avg_duration_ms: number | null;
      call_count: bigint;
      deny_count: bigint;
      distinct_users: bigint;
      downstream_cost_usd: string | null;
      error_count: bigint;
      known_count: bigint;
      mcp_server: string;
      mcp_tool: string | null;
      p95_duration_ms: number | null;
      server_distinct_users: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH tool_stats AS (
      SELECT
        mcp_server,
        mcp_tool,
        COUNT(*)                                                                       AS call_count,
        COUNT(*) FILTER (WHERE tool_was_denied = true)                                AS deny_count,
        COUNT(*) FILTER (WHERE ${toolFailedSql('c')})                                 AS error_count,
        COUNT(*) FILTER (WHERE ${toolOutcomeKnownSql('c')})                           AS known_count,
        AVG(tool_duration_ms)                                                         AS avg_duration_ms,
        PERCENTILE_CONT(0.95) WITHIN GROUP (ORDER BY tool_duration_ms)               AS p95_duration_ms,
        COUNT(DISTINCT user_id)                                                       AS distinct_users,
        ARRAY_AGG(DISTINCT user_id::text)                                             AS user_ids,
        -- P14-004. No COALESCE: NULL here means "no turn linkage on these
        -- events", and collapsing it to 0 would print a measurement where there
        -- is none. Never summed with each other.
        SUM(attributed_cost_usd)::text                                               AS attributed_cost_usd,
        SUM(downstream_cost_usd)::text                                               AS downstream_cost_usd
      FROM ${toolCallsSql(Prisma.sql`
        user_id IN (${uuids})
        AND ts >= ${since}
        AND mcp_server IS NOT NULL
      `)} c
      GROUP BY mcp_server, mcp_tool
    ),
    server_users AS (
      -- Must carry the same filter as tool_stats: this count is rendered as
      -- "N users on this server" next to the per-tool user counts it is supposed
      -- to be an upper bound on, and an unfiltered scan here can make the server
      -- total exceed the sum of its own tools' users.
      SELECT mcp_server, COUNT(DISTINCT user_id) AS distinct_users
      FROM ${toolCallsSql(Prisma.sql`
        user_id IN (${uuids})
        AND ts >= ${since}
        AND mcp_server IS NOT NULL
      `)} c
      GROUP BY mcp_server
    )
    SELECT
      t.mcp_server,
      t.mcp_tool,
      t.call_count,
      t.deny_count,
      t.error_count,
      t.known_count,
      t.avg_duration_ms,
      t.p95_duration_ms,
      t.distinct_users,
      t.user_ids,
      t.attributed_cost_usd,
      t.downstream_cost_usd,
      s.distinct_users AS server_distinct_users
    FROM tool_stats t
    JOIN server_users s USING (mcp_server)
    ORDER BY t.call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      attributedCostUsd: r.attributed_cost_usd != null ? Number(r.attributed_cost_usd) : null,
      avgDurationMs: r.avg_duration_ms !== null ? Math.round(Number(r.avg_duration_ms)) : null,
      callCount: Number(r.call_count),
      denyCount: Number(r.deny_count),
      distinctUsers: Number(r.distinct_users),
      downstreamCostUsd: r.downstream_cost_usd != null ? Number(r.downstream_cost_usd) : null,
      errorCount: Number(r.error_count),
      knownCount: Number(r.known_count),
      mcpServer: r.mcp_server,
      mcpTool: r.mcp_tool,
      p95DurationMs: r.p95_duration_ms !== null ? Math.round(Number(r.p95_duration_ms)) : null,
      serverDistinctUsers: Number(r.server_distinct_users),
    }),
    {
      alsoHide: (r) => isHidden('tool', r.mcp_server, r.mcp_tool),
      name: (r) => [r.mcp_server, r.mcp_tool].filter(Boolean).join('/'),
    },
  );
}

export async function getSkillUsage(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<SkillRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await skillHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      attributed_cost_usd: string | null;
      avg_session_cost_usd: string | null;
      call_count: bigint;
      distinct_users: bigint;
      downstream_cost_usd: string | null;
      kind: string;
      name: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH invocations AS (
      SELECT
        COALESCE(skill_name, slash_command)                            AS name,
        CASE WHEN skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END AS kind,
        session_id,
        user_id,
        COUNT(*)                                                        AS invocation_count,
        -- P14-004: summed per (name, session, user) here and rolled up below, so
        -- the attribution follows exactly the rows this CTE counts.
        SUM(attributed_cost_usd)                                        AS attributed_cost_usd,
        SUM(downstream_cost_usd)                                        AS downstream_cost_usd
      FROM ${skillInvocationsSql(Prisma.sql`
        user_id IN (${uuids})
        AND ts >= ${since}
      `)} c
      GROUP BY
        COALESCE(skill_name, slash_command),
        CASE WHEN skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END,
        session_id,
        user_id
    )
    SELECT
      i.name,
      i.kind,
      ARRAY_AGG(DISTINCT i.user_id::text) AS user_ids,
      SUM(i.invocation_count)::bigint        AS call_count,
      COUNT(DISTINCT i.user_id)::bigint      AS distinct_users,
      SUM(i.attributed_cost_usd)::text       AS attributed_cost_usd,
      SUM(i.downstream_cost_usd)::text       AS downstream_cost_usd,
      -- The pre-P14-004 proxy, kept beside the real numbers rather than
      -- replaced: it is the mean cost of whole sessions that used this skill,
      -- credited entirely to it. Retiring it is someone's decision, not a
      -- side effect of this change.
      AVG(s.total_cost_usd)::text            AS avg_session_cost_usd
    -- run-kind-exempt: the population is fixed by the guarded invocations CTE, so
    -- every session reachable here is already INTERACTIVE. The filter used to sit
    -- here instead of on the events scan, which made call_count/distinct_users an
    -- unfiltered population while avg cost covered only interactive sessions.
    FROM invocations i
    LEFT JOIN interactive_sessions s ON i.session_id = s.session_id
    GROUP BY i.name, i.kind
    ORDER BY call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      attributedCostUsd: r.attributed_cost_usd != null ? Number(r.attributed_cost_usd) : null,
      avgSessionCostUsd: r.avg_session_cost_usd != null ? Number(r.avg_session_cost_usd) : null,
      callCount: Number(r.call_count),
      distinctUsers: Number(r.distinct_users),
      downstreamCostUsd: r.downstream_cost_usd != null ? Number(r.downstream_cost_usd) : null,
      kind: r.kind as 'skill' | 'slash',
      name: r.name,
    }),
    {
      alsoHide: (r) => isHidden('skill', r.kind, r.name),
      limit: 20,
      name: (r) => r.name,
    },
  );
}

// Tier 2: per-team breakdown of skill/slash usage
export async function getTeamSkillMatrix(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<TeamSkillRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const isHidden = await skillHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      call_count: bigint;
      distinct_users: bigint;
      kind: string;
      name: string;
      team_id: string;
      team_name: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT e.user_id::text) AS user_ids,
      COALESCE(e.skill_name, e.slash_command)                                          AS name,
      CASE WHEN e.skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END                 AS kind,
      t.id::text                                                                        AS team_id,
      t.name                                                                            AS team_name,
      COUNT(*)::bigint                                                                  AS call_count,
      COUNT(DISTINCT e.user_id)::bigint                                                 AS distinct_users
    FROM ${skillInvocationsSql(Prisma.sql`user_id IN (${uuids}) AND ts >= ${since}`)} e
    JOIN team_members tm ON e.user_id = tm.user_id AND tm.left_at IS NULL
    JOIN teams t ON tm.team_id = t.id
    GROUP BY
      COALESCE(e.skill_name, e.slash_command),
      CASE WHEN e.skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END,
      t.name,
      t.id
    ORDER BY call_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      callCount: Number(r.call_count),
      distinctUsers: Number(r.distinct_users),
      kind: r.kind as 'skill' | 'slash',
      name: r.name,
      teamName: r.team_name,
    }),
    {
      alsoHide: (r) => isHidden('team', r.kind, r.name, r.team_id),
      limit: 100,
      name: (r) => `${r.name} (${r.team_name})`,
    },
  );
}

// Tier 2: new vs returning users per skill in the given window
export async function getSkillAdoptionFunnel(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<SkillAdoptionRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      name: string;
      new_users: bigint;
      recent_users: bigint;
      returning_users: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH first_use AS (
      SELECT
        user_id,
        COALESCE(skill_name, slash_command) AS name,
        MIN(ts)                              AS first_ts
      FROM interactive_events
      WHERE user_id IN (${uuids})
        AND (skill_name IS NOT NULL OR slash_command IS NOT NULL)
      GROUP BY user_id, COALESCE(skill_name, slash_command)
    ),
    recent_users AS (
      -- Same filter as first_use, or the funnel mixes populations: a user whose
      -- only invocations in the window came from CI would appear in recent_users,
      -- match a pre-window interactive first_use, and be counted as returning.
      SELECT DISTINCT
        user_id,
        COALESCE(skill_name, slash_command) AS name
      FROM interactive_events
      WHERE user_id IN (${uuids})
        AND ts >= ${since}
        AND (skill_name IS NOT NULL OR slash_command IS NOT NULL)
    )
    SELECT
      ru.name,
      ARRAY_AGG(DISTINCT ru.user_id::text) AS user_ids,
      COUNT(DISTINCT ru.user_id)::bigint                                          AS recent_users,
      COUNT(DISTINCT ru.user_id) FILTER (WHERE fu.first_ts >= ${since})::bigint  AS new_users,
      COUNT(DISTINCT ru.user_id) FILTER (WHERE fu.first_ts < ${since})::bigint   AS returning_users
    FROM recent_users ru
    JOIN first_use fu ON ru.user_id = fu.user_id AND ru.name = fu.name
    GROUP BY ru.name
    ORDER BY recent_users DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      name: r.name,
      newUsers: Number(r.new_users),
      recentUsers: Number(r.recent_users),
      returningUsers: Number(r.returning_users),
    }),
    { limit: 20, name: (r) => r.name },
  );
}

// Tier 3: most common skill → skill transitions within sessions (org-wide)
export async function getOrgSkillSequences(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<OrgSkillSequenceRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    { from_skill: string; to_skill: string; transition_count: bigint; user_ids: string[] }[]
  >(Prisma.sql`
    WITH skill_events AS (
      SELECT
        session_id,
        user_id,
        COALESCE(skill_name, slash_command) AS name,
        LEAD(COALESCE(skill_name, slash_command)) OVER (
          PARTITION BY session_id ORDER BY ts
        ) AS next_name
      FROM ${skillInvocationsSql(Prisma.sql`
        user_id IN (${uuids})
        AND ts >= ${since}
      `)} c
    )
    SELECT
      name             AS from_skill,
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      next_name        AS to_skill,
      COUNT(*)::bigint AS transition_count
    FROM skill_events
    WHERE next_name IS NOT NULL
      AND name != next_name
    GROUP BY name, next_name
    ORDER BY transition_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      fromSkill: r.from_skill,
      toSkill: r.to_skill,
      transitionCount: Number(r.transition_count),
    }),
    { limit: 20, name: (r) => `${r.from_skill} to ${r.to_skill}` },
  );
}

// Tier 3: skill correlation with PR CI status (proxy for code quality impact)
export async function getSkillRoi(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<SkillRoiRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    { ci_status: string; session_count: bigint; skill_name: string; user_ids: string[] }[]
  >(Prisma.sql`
    WITH skill_sessions AS (
      SELECT DISTINCT
        COALESCE(e.skill_name, e.slash_command) AS skill_name,
        e.session_id
      -- run-kind-exempt: this CTE is only ever consumed through the INNER JOIN to
      -- the guarded sessions scan below, which drops every non-interactive
      -- session_id it could contribute. The output is per-session, not per-event.
      FROM interactive_events e
      WHERE e.user_id IN (${uuids})
        AND e.ts >= ${since}
        AND (e.skill_name IS NOT NULL OR e.slash_command IS NOT NULL)
    )
    SELECT
      ss.skill_name,
      s.pr_ci_status        AS ci_status,
      COUNT(DISTINCT ss.session_id)::bigint AS session_count,
      ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids
    FROM skill_sessions ss
    JOIN interactive_sessions s ON ss.session_id = s.session_id
    WHERE s.pr_ci_status IS NOT NULL
    GROUP BY ss.skill_name, s.pr_ci_status
    ORDER BY ss.skill_name, session_count DESC
  `);

  // All outcomes of a skill or none: a pass rate without the hidden failures is wrong.
  const skills = [...Map.groupBy(rows, (r) => r.skill_name)].map(([name, outcomes]) => ({
    name,
    outcomes,
    user_ids: outcomes.flatMap((r) => r.user_ids),
  }));
  const shown = holdBack(skills, canViewIndividuals, (s) => s.outcomes, {
    alsoHide: (s) => s.outcomes.some((r) => !groupIsShown(r.user_ids.length, false)),
    name: (s) => s.name,
  });
  return held(mapSkillRoiRows(shownRows(shown).flat()), shown.hidden);
}

/**
 * `pr_ci_status` is the wire enum `SUCCESS | FAILURE | PENDING` (uppercase,
 * packages/schemas session-context). Normalise at the source so every consumer
 * compares against `'success' | 'failure' | 'pending'`; comparing the raw value
 * to lowercase literals made every pass rate 0%.
 */
export function mapSkillRoiRows(
  rows: { ci_status: string; session_count: bigint | number; skill_name: string }[],
): SkillRoiRow[] {
  return rows.map((r) => ({
    ciStatus: r.ci_status.toLowerCase(),
    sessionCount: Number(r.session_count),
    skillName: r.skill_name,
  }));
}

/** The calls the Tools page counts, by people who share with the org. */
const orgToolCalls = (userIds: string[]) => (since: Date) =>
  toolCallsSql(Prisma.sql`
    user_id = ANY(${userIds}::uuid[])
    AND ts >= ${since}
    -- Same population as getToolStats, so the chart adds up to the table.
    AND subagent_type IS NULL
  `);

export async function getDailyToolVolume(
  from: Date,
  canViewIndividuals: boolean,
): Promise<Held<DailyToolVolumeRow>> {
  // Whole days for a viewer, as the plan is about whole days.
  const since = canViewIndividuals ? from : utcDay(from);
  const calls = orgToolCalls(await orgVisibleUserIds(canViewIndividuals ? since : callsSince()));
  const [plan, rows] = await Promise.all([
    callDayPlan(calls, canViewIndividuals),
    getPrisma().$queryRaw<
      { call_count: bigint; day: Date; deny_count: bigint; distinct_users: bigint }[]
    >(Prisma.sql`
      SELECT
        date_trunc('day', ts)                             AS day,
        COUNT(*)                                          AS call_count,
        COUNT(*) FILTER (WHERE tool_was_denied = true)    AS deny_count,
        COUNT(DISTINCT user_id)                           AS distinct_users
      FROM ${calls(since)} c
      GROUP BY date_trunc('day', ts)
      ORDER BY day ASC
    `),
  ]);

  return holdDays(rows, plan, (r) => ({
    callCount: Number(r.call_count),
    day: r.day,
    denyCount: Number(r.deny_count),
    distinctUsers: Number(r.distinct_users),
  }));
}

const DAY_MS = 86_400_000;

/** Whether enough developers were active in this window to state its cost or error counts. */
async function windowIsShown(
  { end, start }: { end: Date; start: Date },
  canViewIndividuals: boolean,
): Promise<boolean> {
  if (canViewIndividuals) {
    return true;
  }
  const rows = await getPrisma().$queryRaw<{ users: bigint }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT s.user_id) AS users
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${start} AND s.started_at < ${end}
      AND COALESCE(vp.share_metadata_with_org, true) = true
  `);
  return groupIsShown(Number(rows[0]?.users ?? 0), false);
}

/** A spike is a sentence about two windows, the recent one and the baseline before it. */
async function spikeIsShown(
  { end, start }: { end: Date; start: Date },
  canViewIndividuals: boolean,
): Promise<boolean> {
  const split = new Date(end.getTime() - SPEND_SPIKE_WINDOW_DAYS * DAY_MS);
  const both = await Promise.all([
    windowIsShown({ end, start: split }, canViewIndividuals),
    windowIsShown({ end: split, start }, canViewIndividuals),
  ]);
  return both.every(Boolean);
}

/** Anomaly detection: cost spikes (see detectSpendSpike) and error spikes. */
export async function getAnomalies(canViewIndividuals: boolean): Promise<AnomalyRow[]> {
  const prisma = getPrisma();
  const anomalies: AnomalyRow[] = [];

  const now = new Date();
  const spike = await getSpendSpike(prisma, now);
  if (spike && (await spikeIsShown(spendSpikeRange(now), canViewIndividuals))) {
    anomalies.push({
      kind: 'spend_spike',
      label: 'Spend spike',
      message: `Spend averaged $${spike.currentCost.toFixed(2)}/day over the last ${SPEND_SPIKE_WINDOW_DAYS} days, ${spike.sigma.toFixed(1)}σ above the ${SPEND_SPIKE_BASELINE_DAYS}-day baseline ($${spike.avgCost.toFixed(2)} ± $${spike.stddev.toFixed(2)}/day).`,
      severity: spike.severity,
    });
  }

  const errorRate = await getHighErrorRate(prisma, now);
  const errorRange = { end: now, start: new Date(now.getTime() - ERROR_RATE_WINDOW_DAYS * DAY_MS) };
  if (errorRate && (await windowIsShown(errorRange, canViewIndividuals))) {
    const { calls, errors } = errorRate;
    anomalies.push({
      kind: 'error_spike',
      label: 'High tool error rate',
      message: `${(errorRate.errorRate * 100).toFixed(1)}% of tool calls failed in the last ${ERROR_RATE_WINDOW_DAYS} days (${errors} errors / ${calls} calls with a known outcome).`,
      severity: errorRate.severity,
    });
  }

  // Per-team spend spike detection (C2): same z-score approach as the org-wide
  // check above, but scoped to each team's own daily spend baseline. Surfaced
  // as individual anomaly rows so a team lead can see which team spiked.
  const teamWindowStart = new Date(
    now.getTime() - TEAM_SPEND_SPIKE_WINDOW_DAYS * 24 * 60 * 60 * 1000,
  );
  const teamBaselineStart = new Date(
    now.getTime() -
      (TEAM_SPEND_SPIKE_WINDOW_DAYS + TEAM_SPEND_SPIKE_BASELINE_DAYS) * 24 * 60 * 60 * 1000,
  );
  const teamRows = await prisma.$queryRaw<
    {
      avg_cost: number;
      base_user_ids: string[];
      baseline_days: number;
      current: number;
      stddev_cost: number;
      team_name: string;
      team_slug: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH team_daily AS (
      SELECT
        t.name                                           AS team_name,
        t.github_slug                                    AS team_slug,
        date_trunc('day', s.started_at)                  AS day,
        SUM(s.total_cost_usd)                            AS daily_cost,
        ARRAY_AGG(DISTINCT s.user_id::text)              AS user_ids
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
      JOIN teams t ON t.id = tm.team_id
      WHERE s.started_at >= ${teamBaselineStart}
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY t.id, t.name, t.github_slug, date_trunc('day', s.started_at)
    ),
    cur AS (
      SELECT team_slug, team_name, AVG(daily_cost) AS current
      FROM team_daily
      WHERE day >= ${teamWindowStart}
      GROUP BY team_slug, team_name
    ),
    base AS (
      SELECT team_slug,
             AVG(daily_cost)   AS avg_cost,
             STDDEV(daily_cost) AS stddev_cost,
             COUNT(*)          AS baseline_days
      FROM team_daily
      WHERE day >= ${teamBaselineStart} AND day < ${teamWindowStart}
      GROUP BY team_slug
    )
    SELECT cur.team_slug, cur.team_name, cur.current, base.avg_cost, base.stddev_cost, base.baseline_days,
           (SELECT ARRAY_AGG(DISTINCT id) FROM team_daily d, UNNEST(d.user_ids) id
            WHERE d.team_slug = cur.team_slug AND d.day >= ${teamWindowStart}) AS user_ids,
           (SELECT ARRAY_AGG(DISTINCT id) FROM team_daily d, UNNEST(d.user_ids) id
            WHERE d.team_slug = cur.team_slug AND d.day < ${teamWindowStart}) AS base_user_ids
    FROM cur JOIN base ON base.team_slug = cur.team_slug
  `);
  for (const r of teamRows) {
    // The message states both windows, so both have to be about enough people.
    if (
      ![r.user_ids, r.base_user_ids].every((ids) => groupIsShown(ids.length, canViewIndividuals))
    ) {
      continue;
    }
    const avg = Number(r.avg_cost);
    const stddev = Number(r.stddev_cost);
    const current = Number(r.current);
    if (
      r.baseline_days < TEAM_SPEND_SPIKE_MIN_BASELINE_DAYS ||
      avg <= 0 ||
      stddev <= 0 ||
      current <= avg + TEAM_SPEND_SPIKE_WARN_SIGMA * stddev
    ) {
      continue;
    }
    const sigma = (current - avg) / stddev;
    anomalies.push({
      kind: 'team_spend_spike',
      label: `Team spend spike: ${r.team_name}`,
      message: `Team "${r.team_name}" avg daily cost in the last ${TEAM_SPEND_SPIKE_WINDOW_DAYS} days ($${current.toFixed(2)}/day) is ${sigma.toFixed(1)}σ above its ${TEAM_SPEND_SPIKE_BASELINE_DAYS}-day baseline ($${avg.toFixed(2)}/day ± $${stddev.toFixed(2)}/day).`,
      severity: sigma >= TEAM_SPEND_SPIKE_CRITICAL_SIGMA ? 'critical' : 'warn',
    });
  }

  return anomalies;
}

// ── Faceted search ─────────────────────────────────────────────────────────────

export type SessionSearchFilters = {
  agentTypes?: string[] | undefined;
  dateFrom?: Date | undefined;
  dateTo?: Date | undefined;
  frictionBand?: FrictionBand | undefined;
  // Jira issue key (exact, case-insensitive — normalized to uppercase).
  jiraKey?: string | undefined;
  model?: string | undefined;
  page?: number | undefined;
  repoId?: string | undefined;
  shapeLabels?: string[] | undefined;
  teamId?: string | undefined;
  toolName?: string | undefined;
  userId?: string | undefined;
};

export type SessionSearchResult = {
  costUsd: number;
  /** Fallback label for password-login users who have no GitHub login. */
  displayName: string | null;
  githubLogin: string | null;
  repoName: string | null;
  sessionId: string;
  startedAt: Date;
  status: string;
  toolCallCount: number;
};

export type SessionSearchPage = {
  page: number;
  pageSize: number;
  results: SessionSearchResult[];
  total: number;
};

const PAGE_SIZE = 50;
/** Session ids per statement when a tool filter resolves to a long id list. */
const TOOL_ID_CHUNK = 10_000;

export async function searchSessions(
  filters: SessionSearchFilters,
  /** viewer_aggregate can only see aggregates — never individual sessions */
  canViewIndividuals: boolean,
): Promise<SessionSearchPage> {
  if (!canViewIndividuals) {
    return { page: 1, pageSize: PAGE_SIZE, results: [], total: 0 };
  }

  const prisma = getPrisma();
  const page = Math.max(1, filters.page ?? 1);

  // Collect org-visible user IDs (respect privacy policy)
  const since = filters.dateFrom ?? new Date(0);
  let scopedUserIds: string[] | undefined;

  if (filters.userId) {
    scopedUserIds = [filters.userId];
  } else if (filters.teamId) {
    const members = await prisma.teamMember.findMany({
      select: { userId: true },
      where: { leftAt: null, teamId: filters.teamId },
    });
    scopedUserIds = members.map((m) => m.userId);
  }

  const visibleIds = await orgVisibleUserIds(since);
  const finalUserIds = scopedUserIds
    ? scopedUserIds.filter((id) => visibleIds.includes(id))
    : visibleIds;

  if (finalUserIds.length === 0) {
    return { page, pageSize: PAGE_SIZE, results: [], total: 0 };
  }

  // Build Prisma where clause
  const where: Prisma.SessionWhereInput = {
    // Same population as every other session list, and as the guarded tool-name
    // sub-query below — which would otherwise be the only filtered leg here.
    runKind: 'INTERACTIVE',
    userId: { in: finalUserIds },
    ...(filters.dateFrom ? { startedAt: { gte: filters.dateFrom } } : {}),
    ...(filters.dateTo
      ? {
          startedAt: {
            ...(filters.dateFrom ? { gte: filters.dateFrom } : {}),
            lte: filters.dateTo,
          },
        }
      : {}),
    ...(filters.jiraKey ? { jiraKey: filters.jiraKey.trim().toUpperCase() } : {}),
    ...(filters.model ? { primaryModel: filters.model } : {}),
    ...(filters.repoId ? { repoId: filters.repoId } : {}),
    ...(filters.shapeLabels?.length ? { shapeLabel: { in: filters.shapeLabels } } : {}),
    ...(filters.agentTypes?.length
      ? { agentType: { in: filters.agentTypes as $Enums.AgentType[] } }
      : {}),
    ...(filters.frictionBand ? { frictionScore: frictionBandWhere(filters.frictionBand) } : {}),
  };

  // The tool filter lives on `events`, which Prisma cannot reach, so it resolves to
  // session ids first: newest first, and every match. A cap here silently made
  // `total` wrong and could drop recent sessions.
  let idChunks: (string[] | undefined)[] = [undefined];
  if (filters.toolName) {
    const matches = await prisma.$queryRaw<{ session_id: string }[]>(Prisma.sql`
      SELECT s.session_id::text AS session_id
      FROM interactive_sessions s
      WHERE s.user_id = ANY(${finalUserIds}::uuid[])
        AND s.started_at >= ${since}
        ${filters.dateTo ? Prisma.sql`AND s.started_at <= ${filters.dateTo}` : Prisma.empty}
        AND s.session_id IN (
          SELECT e.session_id FROM interactive_events e
          WHERE e.tool_name = ${filters.toolName} AND e.ts >= ${since}
        )
      ORDER BY s.started_at DESC, s.session_id
    `);
    // Postgres caps the parameters of one statement, so a long list goes in pieces.
    // The pieces are in date order, so reading them in turn keeps the list sorted.
    const ids = matches.map((r) => r.session_id);
    idChunks = Array.from({ length: Math.ceil(ids.length / TOOL_ID_CHUNK) }, (_, i) =>
      ids.slice(i * TOOL_ID_CHUNK, (i + 1) * TOOL_ID_CHUNK),
    );
  }

  const chunkWheres = idChunks.map((ids) => (ids ? { ...where, sessionId: { in: ids } } : where));
  const counts = await Promise.all(chunkWheres.map((w) => prisma.session.count({ where: w })));
  const total = counts.reduce((sum, n) => sum + n, 0);

  const findPage = (w: Prisma.SessionWhereInput, skip: number, take: number) =>
    prisma.session.findMany({
      include: {
        repo: { select: { githubName: true, githubOwner: true } },
        user: { select: { displayName: true, githubLogin: true } },
      },
      // The id breaks ties: sessions sharing a started_at (an import, the seed) otherwise
      // repeat or go missing across page boundaries.
      orderBy: [{ startedAt: 'desc' }, { sessionId: 'desc' }],
      skip,
      take,
      where: w,
    });
  const rows: Awaited<ReturnType<typeof findPage>> = [];
  let skip = (page - 1) * PAGE_SIZE;
  for (const [i, w] of chunkWheres.entries()) {
    const count = counts[i] ?? 0;
    if (skip < count && rows.length < PAGE_SIZE) {
      rows.push(...(await findPage(w, skip, PAGE_SIZE - rows.length)));
    }
    skip = Math.max(0, skip - count);
  }

  return {
    page,
    pageSize: PAGE_SIZE,
    results: rows.map((s) => ({
      costUsd: Number(s.totalCostUsd),
      displayName: s.user.displayName,
      githubLogin: s.user.githubLogin,
      repoName: s.repo ? `${s.repo.githubOwner}/${s.repo.githubName}` : null,
      sessionId: s.sessionId,
      startedAt: s.startedAt,
      status: s.status,
      toolCallCount: s.toolCallCount,
    })),
    total,
  };
}

// ── Transcript FTS ─────────────────────────────────────────────────────────────

export type TranscriptSearchResult = {
  excerpt: string;
  githubLogin: string | null;
  messageIdx: number;
  /** The session's owner. Every caller audits a `VIEW_TRANSCRIPT` against it before showing the excerpt. */
  ownerUserId: string;
  role: string;
  sessionId: string;
  ts: Date | null;
};

export async function searchTranscripts(
  query: string,
  canViewIndividuals: boolean,
  limit = 20,
): Promise<TranscriptSearchResult[]> {
  // Org transcript search: only sessions from users who opted into org transcript
  // sharing. Delegates to the shared FTS core; the scope predicate stays in SQL.
  if (!canViewIndividuals || !query.trim()) {
    return [];
  }

  const matches = await searchTranscriptMatches(
    query,
    {
      // Cross-user surface: same interactive-only population as the rest of /org.
      runKind: 'interactive-only',
      where: Prisma.sql`AND COALESCE(vp.share_transcripts_with_org, false) = true`,
    },
    limit,
  );

  return matches.map((m) => ({
    excerpt: m.excerpt,
    githubLogin: m.githubLogin,
    messageIdx: m.messageIdx,
    ownerUserId: m.userId,
    role: m.role,
    sessionId: m.sessionId,
    ts: m.ts,
  }));
}

// ── Adoption analytics (category 5) ──────────────────────────────────────────

export type ActiveUsersTrendRow = {
  activeUsers: number;
  day: Date;
};

export async function getActiveUsersTrend(
  since: Date,
  granularity: 'day' | 'week' = 'week',
): Promise<ActiveUsersTrendRow[]> {
  const truncExpr =
    granularity === 'week'
      ? Prisma.sql`date_trunc('week', s.started_at)`
      : Prisma.sql`date_trunc('day', s.started_at)`;

  const rows = await getPrisma().$queryRaw<{ active_users: bigint; bucket: Date }[]>(Prisma.sql`
    SELECT
      ${truncExpr}              AS bucket,
      COUNT(DISTINCT s.user_id) AS active_users
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY ${truncExpr}
    ORDER BY bucket ASC
  `);

  return rows.map((r) => ({ activeUsers: Number(r.active_users), day: r.bucket }));
}

export type AdoptionByTeamRow = {
  activeUsers: number;
  /** Of the members who share. Null when nobody in the team does: not known, not 0%. */
  adoptionRate: number | null;
  /** Members who share activity with the org. The others are not counted anywhere here. */
  sharingMembers: number;
  teamName: string;
  teamSlug: string;
};

export async function getAdoptionByTeam(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<AdoptionByTeamRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      active_users: bigint;
      team_name: string;
      team_slug: string;
      sharing_ids: string[] | null;
      user_ids: string[] | null;
    }[]
  >(Prisma.sql`
    SELECT
      ARRAY_AGG(DISTINCT s.user_id::text) FILTER (WHERE s.user_id IS NOT NULL) AS user_ids,
      t.name                    AS team_name,
      t.github_slug             AS team_slug,
      ARRAY_AGG(DISTINCT u.id::text) FILTER (WHERE COALESCE(vp.share_metadata_with_org, true))
                                AS sharing_ids,
      COUNT(DISTINCT s.user_id)  AS active_users
    FROM teams t
    JOIN team_members tm ON tm.team_id = t.id AND tm.left_at IS NULL
    JOIN users u ON u.id = tm.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    LEFT JOIN interactive_sessions s
      ON s.user_id = u.id
      AND s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY t.id, t.name, t.github_slug
    ORDER BY active_users DESC
  `);

  return holdBack(
    rows.map((r) => {
      const sharing = r.sharing_ids ?? [];
      // "0 of 1 active" is about that one member, although nobody was active.
      return { ...r, sharing, user_ids: isSmall(sharing.length) ? sharing : r.user_ids };
    }),
    canViewIndividuals,
    (r) => {
      const active = Number(r.active_users);
      return {
        activeUsers: active,
        adoptionRate: r.sharing.length > 0 ? active / r.sharing.length : null,
        sharingMembers: r.sharing.length,
        teamName: r.team_name,
        teamSlug: r.team_slug,
      };
    },
    { name: (r) => r.team_name },
  );
}

export type SessionFrequencyBucket = {
  bucket: string;
  /** Null: hidden, because it is one or two developers. */
  userCount: number | null;
};

const FREQUENCY_BUCKET_ORDER = [
  'Inactive',
  'Light (1–4)',
  'Moderate (5–19)',
  'Active (20–49)',
  'Power (50+)',
] as const;

export async function getSessionFrequencyDistribution(
  since: Date,
  canViewIndividuals: boolean,
): Promise<SessionFrequencyBucket[]> {
  const rows = await getPrisma().$queryRaw<
    { bucket: string; user_count: bigint; user_ids: string[] }[]
  >(Prisma.sql`
    WITH per_user AS (
      SELECT
        u.id,
        COUNT(s.session_id) AS session_count
      FROM users u
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      LEFT JOIN interactive_sessions s
        ON s.user_id = u.id
        AND s.started_at >= ${since}
      WHERE u.deactivated_at IS NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY u.id
    )
    SELECT
      CASE
        WHEN session_count = 0  THEN 'Inactive'
        WHEN session_count < 5  THEN 'Light (1–4)'
        WHEN session_count < 20 THEN 'Moderate (5–19)'
        WHEN session_count < 50 THEN 'Active (20–49)'
        ELSE                         'Power (50+)'
      END AS bucket,
      COUNT(*) AS user_count,
      ARRAY_AGG(id::text) AS user_ids
    FROM per_user
    GROUP BY bucket
  `);

  const shown = shownRows(holdBack(rows, canViewIndividuals, (r) => r, { name: (r) => r.bucket }));
  return FREQUENCY_BUCKET_ORDER.map((bucket) => ({
    bucket,
    userCount: rows.some((r) => r.bucket === bucket)
      ? Number(shown.find((r) => r.bucket === bucket)?.user_count ?? 0) || null
      : 0,
  }));
}

// ── PR delivery analytics (category 4) ───────────────────────────────────────

export type OrgPRDeliveryStats = {
  avgCostPerPR: number;
  medianCostPerPR: number | null;
  medianTimeToMergeHours: number | null;
  mergeRate: number;
  mergedPRs: number;
  revertRate: number;
  revertedPRs: number;
  totalPRs: number;
};

export async function getOrgPRDeliveryStats(since: Date): Promise<OrgPRDeliveryStats> {
  const rows = await getPrisma().$queryRaw<
    {
      avg_cost_per_pr: number | null;
      median_cost_per_pr: number | null;
      median_ttm_hours: number | null;
      merged_prs: bigint;
      reverted_prs: bigint;
      total_prs: bigint;
    }[]
  >(Prisma.sql`
    SELECT
      COUNT(pr.github_id)                                                         AS total_prs,
      COUNT(pr.github_id) FILTER (WHERE pr.state = 'MERGED')                     AS merged_prs,
      COUNT(pr.github_id) FILTER (WHERE pr.reverted_at IS NOT NULL)               AS reverted_prs,
      PERCENTILE_CONT(0.5) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (pr.merged_at - pr.opened_at)) / 3600
      ) FILTER (WHERE pr.state = 'MERGED' AND pr.opened_at IS NOT NULL AND pr.merged_at IS NOT NULL)
                                                                                  AS median_ttm_hours,
      AVG(prr.total_cost_usd)                                                     AS avg_cost_per_pr,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY prr.total_cost_usd)            AS median_cost_per_pr
    FROM pull_requests pr
    LEFT JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    WHERE pr.opened_at >= ${since}
  `);

  const r = rows[0];
  const total = Number(r?.total_prs ?? 0);
  const merged = Number(r?.merged_prs ?? 0);
  const reverted = Number(r?.reverted_prs ?? 0);

  return {
    avgCostPerPR: Number(r?.avg_cost_per_pr ?? 0),
    medianCostPerPR: r?.median_cost_per_pr != null ? Number(r.median_cost_per_pr) : null,
    medianTimeToMergeHours: r?.median_ttm_hours != null ? Number(r.median_ttm_hours) : null,
    mergedPRs: merged,
    mergeRate: total > 0 ? merged / total : 0,
    revertedPRs: reverted,
    revertRate: merged > 0 ? reverted / merged : 0,
    totalPRs: total,
  };
}

export type PRWeeklyTrendRow = {
  /** Null: hidden. The count of PRs is an org fact, their cost is about who worked on them. */
  avgCostUsd: number | null;
  mergedPRs: number;
  totalCostUsd: number | null;
  week: Date;
};

/** The last `weeks` calendar weeks, this one included. A week without a merge is a zero row. */
export async function getPRWeeklyTrend(
  weeks: number,
  canViewIndividuals: boolean,
): Promise<PRWeeklyTrendRow[]> {
  const rows = await getPrisma().$queryRaw<
    {
      avg_cost_usd: number;
      merged_prs: bigint;
      total_cost_usd: number;
      user_ids: string[] | null;
      week: Date;
    }[]
  >(Prisma.sql`
    SELECT
      w.week,
      COUNT(pr.github_id)                     AS merged_prs,
      ${prPeopleSql()}                         AS user_ids,
      COALESCE(SUM(prr.total_cost_usd), 0)    AS total_cost_usd,
      COALESCE(AVG(prr.total_cost_usd), 0)    AS avg_cost_usd
    FROM generate_series(
      date_trunc('week', now()) - make_interval(weeks => ${weeks - 1}::int),
      date_trunc('week', now()),
      interval '1 week'
    ) AS w (week)
    LEFT JOIN pull_requests pr
      ON pr.state = 'MERGED'
      AND pr.merged_at >= w.week
      AND pr.merged_at < w.week + interval '1 week'
    LEFT JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    GROUP BY w.week
    ORDER BY w.week ASC
  `);

  const withCost = shownRows(holdBack(rows, canViewIndividuals, (r) => r));
  return rows.map((r) => ({
    avgCostUsd: withCost.includes(r) ? Number(r.avg_cost_usd) : null,
    mergedPRs: Number(r.merged_prs),
    totalCostUsd: withCost.includes(r) ? Number(r.total_cost_usd) : null,
    week: r.week,
  }));
}

export type TopRepoPRRow = {
  avgCostUsd: number;
  medianTimeToMergeHours: number | null;
  mergedPRs: number;
  repoName: string;
  repoOwner: string;
};

export async function getTopReposByPR(
  since: Date,
  canViewIndividuals: boolean,
  limit = 10,
): Promise<Held<TopRepoPRRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      avg_cost_usd: number;
      median_ttm_hours: number | null;
      merged_prs: bigint;
      repo_name: string;
      repo_owner: string;
      user_ids: string[] | null;
    }[]
  >(Prisma.sql`
    SELECT
      r.github_owner                                                       AS repo_owner,
      r.github_name                                                        AS repo_name,
      COUNT(pr.github_id)                                                  AS merged_prs,
      ${prPeopleSql()}                                                      AS user_ids,
      COALESCE(AVG(prr.total_cost_usd), 0)                                 AS avg_cost_usd,
      PERCENTILE_CONT(0.5) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (pr.merged_at - pr.opened_at)) / 3600
      ) FILTER (WHERE pr.opened_at IS NOT NULL AND pr.merged_at IS NOT NULL)
                                                                           AS median_ttm_hours
    FROM repos r
    JOIN pull_requests pr
      ON pr.repo_id = r.id
      AND pr.state = 'MERGED'
      AND pr.merged_at >= ${since}
    LEFT JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    GROUP BY r.id, r.github_owner, r.github_name
    ORDER BY merged_prs DESC
  `);

  return holdBack(
    rows,
    // Also when it is the only one: these PRs were merged in the period, the totals next to
    // them are of those opened in it, so this is not a number the reader has already.
    canViewIndividuals,
    (r) => ({
      avgCostUsd: Number(r.avg_cost_usd),
      medianTimeToMergeHours: r.median_ttm_hours != null ? Number(r.median_ttm_hours) : null,
      mergedPRs: Number(r.merged_prs),
      repoName: r.repo_name,
      repoOwner: r.repo_owner,
    }),
    { limit, name: (r) => `${r.repo_owner}/${r.repo_name}` },
  );
}

// ── Cross-team benchmarking (category 7) ─────────────────────────────────────

export type TeamBenchmarkRow = {
  avgCostPerSession: number;
  frictionP50: number | null;
  sessionCount: number;
  sessionsPerUserPerWeek: number;
  teamName: string;
  teamSlug: string;
  /** Null when no call in the window had a known outcome: not reported, not 100%. */
  toolSuccessRate: number | null;
  userCount: number;
};

export type OrgBenchmarkMedians = {
  avgCostPerSession: number;
  frictionP50: number | null;
  sessionsPerUserPerWeek: number;
  /** Null when no call in the window had a known outcome: not reported, not 100%. */
  toolSuccessRate: number | null;
};

export type TeamBenchmarksResult = {
  /** Of the teams listed, so a hidden team's value cannot turn up as the median. */
  medians: OrgBenchmarkMedians;
  teams: Held<TeamBenchmarkRow>;
};

/** Median of an ascending-sorted list. Exported for its test. */
export function arrayMedian(sorted: number[]): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const mid = Math.floor(sorted.length / 2);
  const upper = sorted[mid] as number;
  // An even count has no middle value: the median is the mean of the two around it.
  return sorted.length % 2 === 1 ? upper : ((sorted[mid - 1] as number) + upper) / 2;
}

/** A team with fewer sessions than this is not compared with others. */
const MIN_BENCHMARK_SESSIONS = 5;

export async function getTeamBenchmarks(
  since: Date,
  canViewIndividuals: boolean,
  weeks = 4,
): Promise<TeamBenchmarksResult> {
  const rows = await getPrisma().$queryRaw<
    {
      avg_cost_per_session: number;
      friction_p50: number | null;
      session_count: bigint;
      team_name: string | null;
      team_slug: string | null;
      known_tool_calls: bigint;
      total_tool_errors: bigint;
      user_count: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH ${toolOutcomesCte('user_id', since)},
    team_outcomes AS (
      SELECT tm.team_id,
             SUM(o.known_calls)::bigint  AS known_calls,
             SUM(o.failed_calls)::bigint AS failed_calls
      FROM team_members tm
      JOIN outcomes o ON o.key = tm.user_id
      WHERE tm.left_at IS NULL
      GROUP BY tm.team_id
    )
    SELECT
      t.name                                                               AS team_name,
      t.github_slug                                                        AS team_slug,
      COUNT(DISTINCT s.user_id)                                            AS user_count,
      COUNT(s.session_id)                                                  AS session_count,
      ARRAY_AGG(DISTINCT s.user_id::text)                                  AS user_ids,
      COALESCE(AVG(s.total_cost_usd), 0)                                   AS avg_cost_per_session,
      PERCENTILE_CONT(0.5) WITHIN GROUP (ORDER BY s.friction_score)
        FILTER (WHERE s.friction_score IS NOT NULL)                        AS friction_p50,
      COALESCE(MAX(tmo.known_calls), 0)                                    AS known_tool_calls,
      COALESCE(MAX(tmo.failed_calls), 0)                                   AS total_tool_errors
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    -- Outer joins: people without a team are part of the org total next to this table.
    LEFT JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
    LEFT JOIN teams t ON t.id = tm.team_id
    LEFT JOIN team_outcomes tmo ON tmo.team_id = t.id
    WHERE s.started_at >= ${since}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    GROUP BY t.id, t.name, t.github_slug
    ORDER BY session_count DESC
  `);

  const all = holdBack(
    rows,
    canViewIndividuals,
    (r): TeamBenchmarkRow => {
      const sessions = Number(r.session_count);
      const users = Number(r.user_count);
      const known = Number(r.known_tool_calls);
      const errors = Number(r.total_tool_errors);
      return {
        avgCostPerSession: Number(r.avg_cost_per_session),
        frictionP50: r.friction_p50 != null ? Number(r.friction_p50) : null,
        sessionCount: sessions,
        sessionsPerUserPerWeek: users > 0 && weeks > 0 ? sessions / users / weeks : 0,
        teamName: r.team_name ?? '',
        teamSlug: r.team_slug ?? '',
        toolSuccessRate: known > 0 ? 1 - errors / known : null,
        userCount: users,
      };
    },
    TEAMS,
  );
  // After hiding, so this table and `getCostByTeam` hide the same teams: sessions times
  // the average is the cost listed there.
  const teams = shownRows(all).filter((t) => t.sessionCount >= MIN_BENCHMARK_SESSIONS);

  const sorted = {
    cost: [...teams.map((t) => t.avgCostPerSession)].sort((a, b) => a - b),
    friction: [...teams.map((t) => t.frictionP50).filter((v) => v != null)].sort(
      (a, b) => (a as number) - (b as number),
    ) as number[],
    spw: [...teams.map((t) => t.sessionsPerUserPerWeek)].sort((a, b) => a - b),
    success: teams
      .map((t) => t.toolSuccessRate)
      .filter((v): v is number => v !== null)
      .sort((a, b) => a - b),
  };

  return {
    medians: {
      avgCostPerSession: arrayMedian(sorted.cost) ?? 0,
      frictionP50: arrayMedian(sorted.friction),
      sessionsPerUserPerWeek: arrayMedian(sorted.spw) ?? 0,
      toolSuccessRate: arrayMedian(sorted.success),
    },
    teams: held(teams, all.hidden),
  };
}

// ── Feature B + E: org delta-aware summary ─────────────────────────────────────

export async function getOrgSummaryWithDelta(
  range: number,
  canViewIndividuals: boolean,
): Promise<{
  current: OrgSummary;
  deltas: {
    activeUsers: number | null;
    cacheHitRate: number | null;
    sessionCount: number | null;
    totalCostUsd: number | null;
    totalHours: number | null;
  };
  /** Null: hidden, because it is one or two developers. */
  prior: OrgSummary | null;
}> {
  const currentStart = daysAgo(range);
  const priorStart = daysAgo(2 * range);
  const priorEnd = currentStart;

  const [current, prior] = await Promise.all([
    getOrgSummaryWindow(currentStart),
    getOrgSummaryWindow(priorStart, priorEnd),
  ]);

  // A change against a period of one or two developers gives their numbers away.
  const priorIsShown = groupIsShown(prior.activeUsers, canViewIndividuals);
  const delta = (cur: number, prev: number): number | null =>
    prev > 0 && priorIsShown ? (cur - prev) / prev : null;

  return {
    current,
    deltas: {
      activeUsers: delta(current.activeUsers, prior.activeUsers),
      cacheHitRate: delta(current.cacheHitRate, prior.cacheHitRate),
      sessionCount: delta(current.sessionCount, prior.sessionCount),
      totalCostUsd: delta(current.totalCostUsd, prior.totalCostUsd),
      totalHours: delta(current.totalHours, prior.totalHours),
    },
    prior: priorIsShown ? prior : null,
  };
}

// ── Feature D: adoption funnel ─────────────────────────────────────────────────

export type OrgAdoptionFunnel = {
  active30d: number;
  active30dDelta: number | null;
  active7d: number;
  everUsers: number;
  newThisMonth: number;
};

export async function getOrgAdoptionFunnel(range: number): Promise<OrgAdoptionFunnel> {
  const prisma = getPrisma();

  const currentWindowStart = daysAgo(range);
  const thirtyDaysAgo = daysAgo(30);
  const sevenDaysAgo = daysAgo(7);
  const sixtyDaysAgo = daysAgo(60);

  // Visibility predicate fragment (reused across queries)
  const [everRow, active30dRow, active7dRow, newThisMonthRow, priorActive30dRow] =
    await Promise.all([
      // everUsers: org-visible non-deactivated users with at least one session ever
      prisma.$queryRaw<[{ cnt: bigint }]>(Prisma.sql`
        SELECT COUNT(DISTINCT u.id) AS cnt
        FROM users u
        JOIN interactive_sessions s ON s.user_id = u.id
        LEFT JOIN visibility_policies vp ON vp.user_id = u.id
        WHERE u.deactivated_at IS NULL
          AND COALESCE(vp.share_metadata_with_org, true) = true
      `),
      // active30d: distinct org-visible users with a session in the last 30 days
      prisma.$queryRaw<[{ cnt: bigint }]>(Prisma.sql`
        SELECT COUNT(DISTINCT u.id) AS cnt
        FROM users u
        JOIN interactive_sessions s ON s.user_id = u.id
        LEFT JOIN visibility_policies vp ON vp.user_id = u.id
        WHERE u.deactivated_at IS NULL
          AND COALESCE(vp.share_metadata_with_org, true) = true
          AND s.started_at >= ${thirtyDaysAgo}
      `),
      // active7d: distinct org-visible users with a session in the last 7 days
      prisma.$queryRaw<[{ cnt: bigint }]>(Prisma.sql`
        SELECT COUNT(DISTINCT u.id) AS cnt
        FROM users u
        JOIN interactive_sessions s ON s.user_id = u.id
        LEFT JOIN visibility_policies vp ON vp.user_id = u.id
        WHERE u.deactivated_at IS NULL
          AND COALESCE(vp.share_metadata_with_org, true) = true
          AND s.started_at >= ${sevenDaysAgo}
      `),
      // newThisMonth: users whose FIRST-ever session falls within [daysAgo(range), now)
      prisma.$queryRaw<[{ cnt: bigint }]>(Prisma.sql`
        SELECT COUNT(*) AS cnt
        FROM (
          SELECT u.id
          FROM users u
          JOIN interactive_sessions s ON s.user_id = u.id
          LEFT JOIN visibility_policies vp ON vp.user_id = u.id
          WHERE u.deactivated_at IS NULL
            AND COALESCE(vp.share_metadata_with_org, true) = true
          GROUP BY u.id
          HAVING MIN(s.started_at) >= ${currentWindowStart}
        ) t
      `),
      // prior active30d: sessions in [daysAgo(60), daysAgo(30))
      prisma.$queryRaw<[{ cnt: bigint }]>(Prisma.sql`
        SELECT COUNT(DISTINCT u.id) AS cnt
        FROM users u
        JOIN interactive_sessions s ON s.user_id = u.id
        LEFT JOIN visibility_policies vp ON vp.user_id = u.id
        WHERE u.deactivated_at IS NULL
          AND COALESCE(vp.share_metadata_with_org, true) = true
          AND s.started_at >= ${sixtyDaysAgo}
          AND s.started_at < ${thirtyDaysAgo}
      `),
    ]);

  const active30d = Number(active30dRow[0]?.cnt ?? 0);
  const priorActive30d = Number(priorActive30dRow[0]?.cnt ?? 0);
  const active30dDelta = priorActive30d > 0 ? (active30d - priorActive30d) / priorActive30d : null;

  return {
    active7d: Number(active7dRow[0]?.cnt ?? 0),
    active30d,
    active30dDelta,
    everUsers: Number(everRow[0]?.cnt ?? 0),
    newThisMonth: Number(newThisMonthRow[0]?.cnt ?? 0),
  };
}

// ── Feature F: team model governance ──────────────────────────────────────────

// ── Skill analytics — daily volume & per-skill detail ──────────────────────────

export type DailySkillVolumeRow = {
  day: Date;
  distinctUsers: number;
  invocationCount: number;
};

export type SkillTopUserRow = {
  displayName: string | null;
  /** Null for a password-login user: show `displayName` instead. */
  githubLogin: string | null;
  invocationCount: number;
  sessionCount: number;
};

export type SkillCostComparisonRow = {
  avgCostUsd: number;
  hasSkill: boolean;
  sessionCount: number;
};

/** Uses of any skill per day, or of the one `where` picks. */
async function skillDays(
  from: Date,
  canViewIndividuals: boolean,
  where: Prisma.Sql,
): Promise<Held<DailySkillVolumeRow>> {
  const since = canViewIndividuals ? from : utcDay(from);
  const userIds = await orgVisibleUserIds(canViewIndividuals ? since : callsSince());
  const calls = (start: Date) =>
    skillInvocationsSql(
      Prisma.sql`user_id = ANY(${userIds}::uuid[]) AND ts >= ${start} AND ${where}`,
    );
  const [plan, rows] = await Promise.all([
    callDayPlan(calls, canViewIndividuals),
    getPrisma().$queryRaw<{ day: Date; distinct_users: bigint; invocation_count: bigint }[]>(
      Prisma.sql`
        SELECT
          date_trunc('day', ts)           AS day,
          COUNT(*)::bigint                AS invocation_count,
          COUNT(DISTINCT user_id)::bigint AS distinct_users
        FROM ${calls(since)} c
        GROUP BY date_trunc('day', ts)
        ORDER BY day ASC
      `,
    ),
  ]);
  return holdDays(rows, plan, (r) => ({
    day: r.day,
    distinctUsers: Number(r.distinct_users),
    invocationCount: Number(r.invocation_count),
  }));
}

export async function getDailySkillVolume(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<DailySkillVolumeRow>> {
  return skillDays(since, canViewIndividuals, Prisma.sql`TRUE`);
}

export async function getOrgSkillDailyTrend(
  name: string,
  kind: 'skill' | 'slash',
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<DailySkillVolumeRow>> {
  const [isHidden, days] = await Promise.all([
    orgVisibleUserIds(since).then((ids) => skillHidingPlan(ids, since, canViewIndividuals)),
    skillDays(
      since,
      canViewIndividuals,
      Prisma.sql`COALESCE(skill_name, slash_command) = ${name}
        AND CASE WHEN skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END = ${kind}`,
    ),
  ]);
  const shown = shownRows(days);
  // Next to the skill's total, or in place of it: a hidden skill has no days either.
  return isHidden('skill', kind, name) && shown.length > 0
    ? held<DailySkillVolumeRow>([], {
        count: shown.length + (days.hidden?.count ?? 0),
        names: [...shown.map((d) => trendDayName(d.day)), ...(days.hidden?.names ?? [])],
      })
    : days;
}

export async function getOrgSkillTopUsers(
  name: string,
  kind: 'skill' | 'slash',
  since: Date,
): Promise<SkillTopUserRow[]> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return [];
  }
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      display_name: string | null;
      github_login: string | null;
      invocation_count: bigint;
      session_count: bigint;
    }[]
  >(Prisma.sql`
    SELECT
      u.github_login,
      u.display_name,
      COUNT(*)::bigint                     AS invocation_count,
      COUNT(DISTINCT e.session_id)::bigint AS session_count
    FROM ${skillInvocationsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      AND COALESCE(skill_name, slash_command) = ${name}
      AND CASE WHEN skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END = ${kind}
    `)} e
    JOIN users u ON e.user_id = u.id
    GROUP BY u.id, u.github_login, u.display_name
    ORDER BY invocation_count DESC
    LIMIT 20
  `);
  return rows.map((r) => ({
    displayName: r.display_name,
    githubLogin: r.github_login,
    invocationCount: Number(r.invocation_count),
    sessionCount: Number(r.session_count),
  }));
}

export async function getOrgSkillCostComparison(
  name: string,
  kind: 'skill' | 'slash',
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<SkillCostComparisonRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }
  const isHidden = await skillHidingPlan(userIds, since, canViewIndividuals);
  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    { avg_cost_usd: string | null; has_skill: boolean; session_count: bigint; user_ids: string[] }[]
  >(Prisma.sql`
    SELECT
      has_skill,
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      AVG(total_cost_usd)::text  AS avg_cost_usd,
      COUNT(*)::bigint           AS session_count
    FROM (
      SELECT
        s.session_id,
        s.user_id,
        s.total_cost_usd,
        EXISTS(
          -- run-kind-exempt: correlated to s.session_id on the guarded sessions
          -- scan below, so only interactive sessions are ever probed. This is an
          -- EXISTS flag on that session, not an events population of its own.
          SELECT 1 FROM interactive_events e
          WHERE e.session_id = s.session_id
            AND COALESCE(e.skill_name, e.slash_command) = ${name}
            AND CASE WHEN e.skill_name IS NOT NULL THEN 'skill' ELSE 'slash' END = ${kind}
        ) AS has_skill
      FROM interactive_sessions s
      WHERE s.user_id IN (${uuids})
        AND s.started_at >= ${since}
        AND s.total_cost_usd IS NOT NULL
    ) sub
    GROUP BY has_skill
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      avgCostUsd: r.avg_cost_usd != null ? Number(r.avg_cost_usd) : 0,
      hasSkill: r.has_skill,
      sessionCount: Number(r.session_count),
    }),
    {
      alsoHide: () => isHidden('skill', kind, name),
      name: (r) => (r.has_skill ? 'with the skill' : 'without it'),
    },
  );
}

export type TeamModelGovernanceRow = {
  modelCostPct: number;
  teamName: string;
  teamSlug: string;
  topModel: string;
  topModelCostUsd: number;
  totalCostUsd: number;
};

export async function getTeamModelGovernance(
  since: Date,
  canViewIndividuals: boolean,
  limit = 10,
): Promise<Held<TeamModelGovernanceRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      team_name: string | null;
      team_slug: string | null;
      top_model: string;
      top_model_cost: string;
      total_cost: string;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    WITH team_model AS (
      SELECT
        COALESCE(t.id::text, '')                      AS team_id,
        t.name                                        AS team_name,
        t.github_slug                                 AS team_slug,
        m.model,
        SUM(m.cost_usd)                               AS model_cost,
        ARRAY_AGG(DISTINCT m.user_id::text)           AS user_ids
      FROM ${modelUsageSql(ORG_SESSIONS, since)} m
      LEFT JOIN team_members tm ON tm.user_id = m.user_id AND tm.left_at IS NULL
      LEFT JOIN teams t ON t.id = tm.team_id
      GROUP BY t.id, t.name, t.github_slug, m.model
    ),
    team_total AS (
      SELECT
        team_id,
        team_name,
        team_slug,
        SUM(model_cost) AS total_cost
      FROM team_model
      GROUP BY team_id, team_name, team_slug
    ),
    top_model AS (
      SELECT DISTINCT ON (team_id)
        team_id,
        model,
        model_cost
      FROM team_model
      ORDER BY team_id, model_cost DESC
    )
    SELECT
      tt.team_name,
      tt.team_slug,
      tm.model          AS top_model,
      tm.model_cost     AS top_model_cost,
      tt.total_cost,
      (SELECT ARRAY_AGG(DISTINCT id) FROM team_model x, UNNEST(x.user_ids) id
       WHERE x.team_id = tt.team_id) AS user_ids
    FROM team_total tt
    JOIN top_model tm ON tm.team_id = tt.team_id
    ORDER BY tt.total_cost DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => {
      const totalCostUsd = Number(r.total_cost ?? 0);
      const topModelCostUsd = Number(r.top_model_cost ?? 0);
      return {
        modelCostPct: totalCostUsd > 0 ? (topModelCostUsd / totalCostUsd) * 100 : 0,
        teamName: r.team_name ?? '',
        teamSlug: r.team_slug ?? '',
        topModel: r.top_model,
        topModelCostUsd,
        totalCostUsd,
      };
    },
    { ...TEAMS, limit },
  );
}

export type SubagentStatRow = {
  /**
   * P14-004. Replaces a `SUM(events.cost_usd)` over spawn events, which was
   * non-NULL only because the seed fabricated it. Two lenses on the same
   * dollars, never a total; NULL means no turn linkage, not $0.00.
   */
  attributedCostUsd: number | null;
  avgDurationMs: number | null;
  distinctUsers: number;
  downstreamCostUsd: number | null;
  spawnCount: number;
  subagentType: string | null;
};

export async function getOrgSubagentStats(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<SubagentStatRow>> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return held([]);
  }

  const uuids = Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<
    {
      attributed_cost_usd: string | null;
      avg_duration_ms: number | null;
      distinct_users: bigint;
      downstream_cost_usd: string | null;
      spawn_count: bigint;
      subagent_type: string | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      subagent_type,
      COUNT(*)                        AS spawn_count,
      COUNT(DISTINCT user_id)         AS distinct_users,
      ARRAY_AGG(DISTINCT user_id::text) AS user_ids,
      AVG(tool_duration_ms)           AS avg_duration_ms,
      -- P14-004. SUM(cost_usd) used to sit here and was a fiction: a spawn
      -- event carries no tokens, so it is priced at nothing. These two are the
      -- redistribution of the issuing turn's real cost. Not additive.
      SUM(attributed_cost_usd)::text  AS attributed_cost_usd,
      SUM(downstream_cost_usd)::text  AS downstream_cost_usd
    FROM ${toolCallsSql(Prisma.sql`
      user_id IN (${uuids})
      AND ts >= ${since}
      -- No adapter has ever emitted a 'agent' tool_category (only
      -- 'mcp'/'builtin' — see apps/hook/src/lib/payload.ts and friends).
      -- A sub-agent spawn is identified by carrying a subagent_type instead,
      -- same as getSubagentUsage (insights-queries.ts) and the per-session
      -- breakdown in sessions-queries.ts.
      AND subagent_type IS NOT NULL
    `)} c
    GROUP BY subagent_type
    ORDER BY spawn_count DESC
  `);

  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      attributedCostUsd: r.attributed_cost_usd != null ? Number(r.attributed_cost_usd) : null,
      avgDurationMs: r.avg_duration_ms !== null ? Math.round(Number(r.avg_duration_ms)) : null,
      distinctUsers: Number(r.distinct_users),
      downstreamCostUsd: r.downstream_cost_usd != null ? Number(r.downstream_cost_usd) : null,
      spawnCount: Number(r.spawn_count),
      subagentType: r.subagent_type,
    }),
    { name: (r) => r.subagent_type ?? 'unknown' },
  );
}

// ── Review & CI health (from pr_reviews / pr_check_runs webhooks) ─────────────

export type ReviewHealth = {
  avgReviewsPerPr: number;
  medianHoursToFirstReview: number | null;
  reviewedPrs: number;
  totalReviews: number;
};

// Review latency and burden: how long merged/open work waits for its first
// submitted review, and how many review rounds PRs absorb. Sourced from
// pr_reviews — submitted reviews only (no "requested reviewers" noise), but
// deliberately including comment-only and later-dismissed reviews: both are
// real reviewer engagement, and time-to-first-feedback is the latency signal.
export async function getOrgReviewHealth(since: Date): Promise<ReviewHealth> {
  const rows = await getPrisma().$queryRaw<
    {
      avg_reviews_per_pr: number | null;
      median_hours_to_first_review: number | null;
      reviewed_prs: bigint;
      total_reviews: bigint;
    }[]
  >(Prisma.sql`
    WITH first_review AS (
      SELECT
        rv.repo_id,
        rv.pr_number,
        COUNT(*)                                        AS review_count,
        MIN(rv.submitted_at)                            AS first_review_at
      FROM pr_reviews rv
      JOIN pull_requests pr
        ON pr.repo_id = rv.repo_id AND pr.pr_number = rv.pr_number
      WHERE pr.opened_at >= ${since}
      GROUP BY rv.repo_id, rv.pr_number
    )
    SELECT
      COUNT(*)                                          AS reviewed_prs,
      COALESCE(SUM(fr.review_count), 0)::bigint                 AS total_reviews,
      AVG(fr.review_count)                              AS avg_reviews_per_pr,
      PERCENTILE_CONT(0.5) WITHIN GROUP (
        ORDER BY EXTRACT(EPOCH FROM (fr.first_review_at - pr.opened_at)) / 3600.0
      )                                                 AS median_hours_to_first_review
    FROM first_review fr
    JOIN pull_requests pr
      ON pr.repo_id = fr.repo_id AND pr.pr_number = fr.pr_number
    WHERE fr.first_review_at IS NOT NULL AND pr.opened_at IS NOT NULL
  `);

  const r = rows[0];
  return {
    avgReviewsPerPr: Number(r?.avg_reviews_per_pr ?? 0),
    medianHoursToFirstReview:
      r?.median_hours_to_first_review !== null && r?.median_hours_to_first_review !== undefined
        ? Number(r.median_hours_to_first_review)
        : null,
    reviewedPrs: Number(r?.reviewed_prs ?? 0),
    totalReviews: Number(r?.total_reviews ?? 0),
  };
}

export type CheckHealthRow = {
  checkName: string;
  failureRate: number;
  failures: number;
  totalRuns: number;
};

// Per-check CI health from pr_check_runs: the checks that fail most often on
// agent-linked PRs. A check with a high failure rate across many PRs is either
// guarding real quality issues or flaky — both worth a look.
export async function getOrgCheckHealth(since: Date, limit = 10): Promise<CheckHealthRow[]> {
  const failing = Prisma.join(FAILING_CHECK_CONCLUSIONS);
  const rows = await getPrisma().$queryRaw<
    { check_name: string; failure_rate: number | null; failures: bigint; total_runs: bigint }[]
  >(Prisma.sql`
    SELECT
      cr.name                                                                  AS check_name,
      COUNT(*)                                                                 AS total_runs,
      COUNT(*) FILTER (WHERE cr.conclusion IN (${failing}))  AS failures,
      COUNT(*) FILTER (WHERE cr.conclusion IN (${failing}))::float
        / NULLIF(COUNT(*), 0)                                                  AS failure_rate
    FROM pr_check_runs cr
    WHERE cr.completed_at >= ${since} AND cr.conclusion IS NOT NULL
    GROUP BY cr.name
    HAVING COUNT(*) FILTER (WHERE cr.conclusion IN (${failing})) > 0
    ORDER BY failures DESC, failure_rate DESC
    LIMIT ${limit}
  `);

  return rows.map((r) => ({
    checkName: r.check_name,
    failureRate: Number(r.failure_rate ?? 0),
    failures: Number(r.failures),
    totalRuns: Number(r.total_runs),
  }));
}
