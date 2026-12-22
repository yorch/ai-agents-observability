import type { TeamAccess } from '@ai-agents-observability/access';
import { getAttributionCoverage } from '@ai-agents-observability/queries/attribution-coverage';
import {
  getTeamEffectivenessDistribution,
  getTeamFrictionTrend,
} from '@ai-agents-observability/queries/effectiveness-queries';
import { getModelPolicies } from '@ai-agents-observability/queries/model-policy';
import { getTeamOversight } from '@ai-agents-observability/queries/oversight-queries';
import { getTeamReport } from '@ai-agents-observability/queries/reporting-queries';
import { computeRoutingRecommendations } from '@ai-agents-observability/queries/routing-queries';
import { getTeamCostDuration } from '@ai-agents-observability/queries/scatter-queries';
import { PR_COST_NOTE } from '@ai-agents-observability/queries/small-groups';
import {
  getTeamMcpDetails,
  getTeamModelMix,
  getTeamPrRollups,
  getTeamRoutingBreakdown,
  getTeamSessionFrequencyDistribution,
  getTeamSkillCostComparison,
  getTeamSkillUsage,
  getTeamSubagentStats,
  getTeamSummaryWithDelta,
  getTeamToolStats,
  getTeamTopTools,
  resolveTeamVisibility,
} from '@ai-agents-observability/queries/team-queries';
import { daysAgo } from '@ai-agents-observability/queries/time';
import {
  getTeamActivityHeatmap,
  getTeamConcurrency,
  getTeamTrends,
} from '@ai-agents-observability/queries/trend-queries';
import {
  asUntrusted,
  teamGetMetrics,
  teamGetOverview,
  teamGetReport,
  teamGetTrends,
  teamList,
} from '@ai-agents-observability/schemas';
import {
  rangeDays,
  rangeSince,
  reportOutput,
  toPanel,
  toPanels,
  toSeriesPanel,
} from '../org/shared';
import { defineTool, McpToolError } from '../registry';
import { type LeadTeam, resolveLeadTeams, teamAccessFor } from './access';

const lead = teamAccessFor('lead');

export const teamListTool = defineTool(
  teamList,
  async (ctx) => {
    const { teams } = ctx.access as { teams: LeadTeam[] };
    return {
      items: teams.map((t) => ({
        name: asUntrusted(t.name),
        role: t.role,
        slug: asUntrusted(t.slug),
      })),
    };
  },
  { resolveAccess: (ctx) => resolveLeadTeams(ctx) },
);

export const teamGetOverviewTool = defineTool(
  teamGetOverview,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const days = rangeDays(input.range);
    const since = rangeSince(input.range);
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    const [summary, tools, models, routing, effectiveness, friction, oversight, coverage] =
      await Promise.all([
        getTeamSummaryWithDelta(days, visibleIds),
        getTeamTopTools(since, visibleIds),
        getTeamModelMix(since, visibleIds),
        getTeamRoutingBreakdown(since, visibleIds),
        getTeamEffectivenessDistribution(visibleIds, { since }),
        getTeamFrictionTrend(visibleIds, { since }),
        getTeamOversight(visibleIds, since),
        getAttributionCoverage(visibleIds, since),
      ]);
    const policies = await getModelPolicies(routing.map((r) => r.agentType));
    const recs = computeRoutingRecommendations(routing, days, policies);
    return {
      panels: [
        toPanel('summary', { ...summary.current, ...prefixed('delta_', summary.deltas) }),
        toPanel('model_mix', models),
        toPanel('top_tools', tools),
        ...toPanels('effectiveness', effectiveness as unknown as Record<string, unknown>),
        toPanel('friction_trend', friction),
        ...toPanels('oversight', oversight as unknown as Record<string, unknown>),
        toPanel('routing_recommendations', recs.recommendations),
        toPanel('attribution_coverage', coverage),
      ],
      range: input.range,
      team: asUntrusted(team.teamName),
    };
  },
  { resolveAccess: lead },
);

function prefixed(prefix: string, obj: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [`${prefix}${k}`, v]));
}

export const teamGetMetricsTool = defineTool(
  teamGetMetrics,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const since = rangeSince(input.range);
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    switch (input.view) {
      case 'adoption':
        return toPanel('adoption', await getTeamSessionFrequencyDistribution(visibleIds, since));
      case 'agents':
        return toPanel('agents', await getTeamSubagentStats(visibleIds, since));
      case 'tools':
        return toPanel('tools', await getTeamToolStats(visibleIds, since));
      case 'skills':
        return toPanel('skills', await getTeamSkillUsage(visibleIds, since));
      case 'skill_detail': {
        if (!input.kind || !input.name) {
          throw new McpToolError(
            'invalid_input',
            "skill_detail needs kind ('skill' or 'slash') and name. Take the name from the skills view.",
          );
        }
        return toPanel(
          'skill_detail',
          await getTeamSkillCostComparison(visibleIds, input.name, input.kind, since),
        );
      }
      case 'mcp':
        return toPanel('mcp', await getTeamMcpDetails(visibleIds, since));
      case 'prs': {
        // The PR author's login is individual-level; the team:read aggregate view omits it.
        const rows = await getTeamPrRollups(since, visibleIds);
        return toPanel(
          'prs',
          rows.map(({ authorGithubLogin: _author, sessionCount, ...rest }) => ({
            ...rest,
            visibleSessionCount: sessionCount,
          })),
          PR_COST_NOTE,
        );
      }
      case 'routing':
        return toPanel('routing', await getTeamRoutingBreakdown(since, visibleIds));
    }
  },
  { resolveAccess: lead },
);

export const teamGetTrendsTool = defineTool(
  teamGetTrends,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const since = rangeSince(input.range);
    const until = new Date();
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    const opts = { ...(input.repo ? { repo: input.repo } : {}), until };
    switch (input.view) {
      case 'trends':
        return toSeriesPanel('trends', await getTeamTrends(visibleIds, since, opts));
      case 'heatmap':
        return toSeriesPanel(
          'heatmap',
          await getTeamActivityHeatmap(visibleIds, since, until, 'UTC', input.repo),
        );
      case 'concurrency':
        return toSeriesPanel('concurrency', await getTeamConcurrency(visibleIds, since, opts));
      case 'cost_duration':
        return toSeriesPanel('cost_duration', await getTeamCostDuration(visibleIds, since, opts));
    }
  },
  { resolveAccess: lead },
);

export const teamGetReportTool = defineTool(
  teamGetReport,
  async (ctx, input) => {
    const team = ctx.access as TeamAccess;
    const days = rangeDays(input.range);
    const since = daysAgo(days);
    const until = new Date();
    const { visibleIds } = await resolveTeamVisibility(team.teamId);
    const digest = await getTeamReport({ days, teamLabel: team.teamName, visibleIds });
    const [trends, scatter, concurrency, heatmap] = await Promise.all([
      getTeamTrends(visibleIds, since, { until }),
      getTeamCostDuration(visibleIds, since, { until }),
      getTeamConcurrency(visibleIds, since, { until }),
      getTeamActivityHeatmap(visibleIds, since, until, 'UTC', undefined),
    ]);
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
  },
  { resolveAccess: lead },
);
