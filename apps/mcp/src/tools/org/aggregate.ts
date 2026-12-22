import { canViewIndividuals, isOrgAdmin } from '@ai-agents-observability/access';
import { getOrgCohortFriction } from '@ai-agents-observability/queries/cohort-queries';
import {
  getKnowledgeTopics,
  MIN_CLUSTER_SESSIONS,
} from '@ai-agents-observability/queries/knowledge-queries';
import { getModelPolicies } from '@ai-agents-observability/queries/model-policy';
import {
  getActiveUsersTrend,
  getAgentTypeComparison,
  getCostByModel,
  getCostByTeam,
  getMcpServerDetails,
  getOrgAdoptionFunnel,
  getOrgEffectiveness,
  getOrgFrictionTrend,
  getOrgModelDetail,
  getOrgModelRoutingBreakdown,
  getOrgPRDeliveryStats,
  getOrgSkillCostComparison,
  getOrgSummaryWithDelta,
  getOrgTopTools,
  getSkillUsage,
  getTeamBenchmarks,
  getTeamModelGovernance,
  getToolStats,
  orgViewIsHidden,
} from '@ai-agents-observability/queries/org-queries';
import { getOrgOversight } from '@ai-agents-observability/queries/oversight-queries';
import { listTeamsWithMemberCounts } from '@ai-agents-observability/queries/page-queries/org';
import { getPromptIntents } from '@ai-agents-observability/queries/prompt-queries';
import { getOutcomesByFrictionBand } from '@ai-agents-observability/queries/quality-queries';
import {
  getOrgReport,
  getOrgReportAnalytics,
} from '@ai-agents-observability/queries/reporting-queries';
import { getOrgRoiSummary } from '@ai-agents-observability/queries/roi-queries';
import { sumRoutingSpend } from '@ai-agents-observability/queries/routing-queries';
import { getOrgCostDuration } from '@ai-agents-observability/queries/scatter-queries';
import { getCategoryExposure } from '@ai-agents-observability/queries/security-queries';
import {
  MIN_GROUP_USERS,
  PR_COST_NOTE,
  VIEW_HIDDEN,
} from '@ai-agents-observability/queries/small-groups';
import { getOrgTrends } from '@ai-agents-observability/queries/trend-queries';
import {
  asUntrusted,
  orgGetMetrics,
  orgGetOverview,
  orgGetReport,
  orgListTeams,
  orgSimulateModelRouting,
  simulateRouting,
} from '@ai-agents-observability/schemas';

import { defineTool, McpToolError, type ToolCtx } from '../registry';
import {
  emptyPanel,
  rangeDays,
  rangeSince,
  reportOutput,
  toPanel,
  toPanels,
  toPanelWithExtras,
  toSeriesPanel,
} from './shared';

/**
 * Org aggregates. The role gate (`viewer`: ORG_ADMIN, VIEWER_AGGREGATE, INVESTIGATOR) is
 * the pipeline's org-level predicate. Read-only by construction: nothing here imports or
 * registers projections (design 4.4, "write-on-GET").
 */

/**
 * Rows about one or two developers are individual data, so they need what an individual
 * session needs: the admin role and the `org:sessions` permission (as in sessions.ts).
 */
function seesIndividuals(ctx: ToolCtx): boolean {
  return (
    canViewIndividuals(ctx.principal.orgRole) && ctx.principal.channel.scopes.has('org:sessions')
  );
}

export const orgGetOverviewTool = defineTool(orgGetOverview, async (ctx, input) => {
  const days = rangeDays(input.range);
  const since = rangeSince(input.range);
  const admin = isOrgAdmin(ctx.principal.orgRole);
  const individuals = seesIndividuals(ctx);
  if (await orgViewIsHidden(since, individuals)) {
    return { panels: [emptyPanel('summary', VIEW_HIDDEN)], range: input.range };
  }
  const [summary, byTeam, byModel, tools, effectiveness, friction, oversight, cohort, funnel] =
    await Promise.all([
      getOrgSummaryWithDelta(days, individuals),
      getCostByTeam(since, individuals),
      getCostByModel(since, individuals),
      getOrgTopTools(since, individuals),
      getOrgEffectiveness(since, individuals),
      getOrgFrictionTrend(since, individuals),
      getOrgOversight(since, individuals),
      getOrgCohortFriction(since),
      getOrgAdoptionFunnel(days),
    ]);
  const flat = Object.fromEntries(
    Object.entries(summary.deltas).map(([k, v]) => [`delta_${k}`, v]),
  );
  const panels = [
    toPanel('summary', { ...summary.current, ...flat }),
    toPanel('cost_by_team', byTeam),
    toPanel('cost_by_model', byModel),
    toPanel('top_tools', tools),
    ...toPanels('effectiveness', effectiveness as unknown as Record<string, unknown>),
    toPanel('friction_trend', friction),
    ...toPanels('oversight', oversight as unknown as Record<string, unknown>),
    toPanel('cohort_friction', cohort),
    ...toPanels('adoption_funnel', funnel as unknown as Record<string, unknown>),
  ];
  if (admin) {
    // Admin-only extra: per-team model governance (web gates it the same way).
    panels.push(toPanel('team_model_governance', await getTeamModelGovernance(since, individuals)));
  }
  return { panels, range: input.range };
});

const SMALL_GROUPS = `Rows under ${MIN_CLUSTER_SESSIONS} sessions or ${MIN_GROUP_USERS} developers are left out (suppressed).`;
const REPO_VIEWS = new Set(['trends', 'cost_duration']);
const PR_VIEWS = new Set(['delivery', 'roi']);

export const orgGetMetricsTool = defineTool(orgGetMetrics, async (ctx, input) => {
  const days = rangeDays(input.range);
  const since = rangeSince(input.range);
  const until = new Date();
  const ignored =
    input.agent_type || (input.repo && !REPO_VIEWS.has(input.view))
      ? 'Some filters do not apply to this view and were ignored.'
      : undefined;
  const panel = async (view: string, load: () => Promise<unknown>, note?: string) =>
    toPanelWithExtras(view, await load(), [note, ignored].filter(Boolean).join(' ') || undefined);
  const series = async (view: string, load: () => Promise<unknown[]>) =>
    toSeriesPanel(view, await load(), ignored);

  // PR numbers are not held back: a PR's cost and outcome are org facts (docs/mcp/DESIGN.md).
  const individuals = seesIndividuals(ctx);
  const repo = REPO_VIEWS.has(input.view) ? input.repo : undefined;
  if (!PR_VIEWS.has(input.view) && (await orgViewIsHidden(since, individuals, { repo }))) {
    return emptyPanel(input.view, VIEW_HIDDEN);
  }

  switch (input.view) {
    case 'adoption':
      return panel('adoption', () => getActiveUsersTrend(since, 'week'));
    case 'agents':
      return panel('agents', () => getAgentTypeComparison(since, individuals));
    case 'benchmarks': {
      const result = await getTeamBenchmarks(since, individuals, Math.max(1, Math.round(days / 7)));
      // Per-team detail is admin-only; other viewers see the org medians (web parity).
      return isOrgAdmin(ctx.principal.orgRole)
        ? toPanel('benchmarks', result.teams, ignored)
        : toPanel('benchmarks', result.medians, ignored);
    }
    case 'delivery':
      return panel('delivery', () => getOrgPRDeliveryStats(since), PR_COST_NOTE);
    case 'governance':
      return panel('governance', () => getOrgOversight(since, individuals));
    case 'knowledge':
      return panel('knowledge', () => getKnowledgeTopics(since), SMALL_GROUPS);
    case 'mcp':
      return panel('mcp', () => getMcpServerDetails(since, individuals));
    case 'models':
      return panel('models', () => getOrgModelDetail(since, individuals));
    case 'prompts':
      return panel('prompts', () => getPromptIntents(since), SMALL_GROUPS);
    case 'quality':
      return panel('quality', () => getOutcomesByFrictionBand(since, individuals), PR_COST_NOTE);
    case 'roi':
      return panel('roi', () => getOrgRoiSummary(since), PR_COST_NOTE);
    case 'security':
      return panel('security', () => getCategoryExposure(since, individuals));
    case 'skills':
      return panel('skills', () => getSkillUsage(since, individuals));
    case 'skill_detail': {
      if (!input.kind || !input.name) {
        throw new McpToolError(
          'invalid_input',
          "skill_detail needs kind 'skill' or 'slash' and a name.",
        );
      }
      const { kind, name } = input;
      return panel('skill_detail', () => getOrgSkillCostComparison(name, kind, since, individuals));
    }
    case 'tools':
      return panel('tools', () => getToolStats(since, individuals));
    case 'trends':
      return series('trends', () =>
        getOrgTrends(since, individuals, { ...(input.repo ? { repo: input.repo } : {}), until }),
      );
    case 'cost_duration':
      return series('cost_duration', () =>
        getOrgCostDuration(since, individuals, {
          ...(input.repo ? { repo: input.repo } : {}),
          until,
        }),
      );
  }
});

export const orgGetReportTool = defineTool(orgGetReport, async (ctx, input) => {
  const days = rangeDays(input.range);
  const individuals = seesIndividuals(ctx);
  const [digest, { concurrency, heatmap, notes, scatter, trends }] = await Promise.all([
    getOrgReport(days, individuals),
    getOrgReportAnalytics(days, individuals),
  ]);
  digest.notes.push(...notes);
  digest.analytics = {
    concurrency: concurrency.map((p) => ({ ...p, day: p.day.toISOString().slice(0, 10) })),
    heatmap,
    scatter,
    trends: trends.map((p) => ({
      costUsd: p.costUsd,
      day: p.day.toISOString().slice(0, 10),
      sessionCount: p.sessionCount,
    })),
  };
  return reportOutput(digest, input.format, input.range);
});

export const orgListTeamsTool = defineTool(orgListTeams, async () => {
  const teams = await listTeamsWithMemberCounts();
  return {
    items: teams.map((t) => ({
      members: t._count.members,
      name: asUntrusted(t.name),
      slug: asUntrusted(t.githubSlug),
    })),
  };
});

export const orgSimulateModelRoutingTool = defineTool(
  orgSimulateModelRouting,
  async (ctx, input) => {
    const { agent_type: agentType, from, to } = input;
    if (!agentType || !from || !to) {
      throw new McpToolError('invalid_input', 'agent_type, from and to are required.');
    }
    const days = rangeDays(input.range);
    const since = rangeSince(input.range);
    const routing = await getOrgModelRoutingBreakdown(since, seesIndividuals(ctx));
    const policy = (await getModelPolicies([agentType])).get(agentType);
    if (!policy) {
      throw new McpToolError('not_found', 'No price table for this agent.');
    }
    const { callCount, spendUsd } = sumRoutingSpend(
      routing,
      agentType,
      from,
      policy.cheapCategories,
    );
    const rows = toPanel(
      'routing_source',
      routing.filter((r) => r.agentType === agentType && r.model === from),
    );
    if (spendUsd === null) {
      return {
        current_spend_usd: '0',
        estimated_savings_ratio: 0,
        estimated_savings_usd: '0',
        rows: { ...rows, hint: 'No attributed retrieval spend for this model in the window.' },
      };
    }
    const result = simulateRouting(policy, from, to, {
      sourceCallCount: callCount,
      sourceSpendUsd: spendUsd,
      trafficShare: input.share,
    });
    if (!result) {
      return {
        current_spend_usd: String(spendUsd),
        estimated_savings_ratio: 0,
        estimated_savings_usd: '0',
        rows: {
          ...rows,
          hint: 'Target is not cheaper than the source, or a model is unpriced.',
        },
      };
    }
    const monthly = days > 0 ? 30 / days : 0;
    return {
      current_spend_usd: String(spendUsd),
      estimated_savings_ratio: result.savingRate,
      estimated_savings_usd: String(result.estimatedSavingUsd * monthly),
      rows: { ...rows, hint: 'Savings are a monthly estimate.' },
    };
  },
);
