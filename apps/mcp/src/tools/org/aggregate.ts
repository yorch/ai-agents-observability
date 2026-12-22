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
import {
  hiddenRoutingNote,
  sumRoutingSpend,
} from '@ai-agents-observability/queries/routing-queries';
import { getOrgCostDuration } from '@ai-agents-observability/queries/scatter-queries';
import { getCategoryExposure } from '@ai-agents-observability/queries/security-queries';
import {
  type Held,
  hiddenNote,
  MIN_GROUP_USERS,
  PR_COST_NOTE,
  shownRows,
  VIEW_HIDDEN,
} from '@ai-agents-observability/queries/small-groups';
import { getOrgTrends, REPO_FILTER_WITHHELD } from '@ai-agents-observability/queries/trend-queries';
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

/** Said next to a number that is withheld, because an empty value reads as "none". */
const NULL_IS_HIDDEN = `Null means hidden: fewer than ${MIN_GROUP_USERS} developers.`;
const withheld = (...values: unknown[]) => (values.includes(null) ? NULL_IS_HIDDEN : undefined);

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
    toPanel(
      'summary',
      { ...summary.current, ...flat },
      summary.prior === null ? 'No change shown: the prior period is hidden.' : undefined,
    ),
    toPanel('cost_by_team', byTeam),
    toPanel('cost_by_model', byModel),
    toPanel('top_tools', tools),
    ...toPanels('effectiveness', effectiveness as unknown as Record<string, unknown>),
    toPanel('friction_trend', friction),
    ...toPanels(
      'oversight',
      oversight as unknown as Record<string, unknown>,
      withheld(oversight.lowOversightShare),
    ),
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
  const series = async (view: string, load: () => Promise<unknown[] | Held<unknown>>) =>
    toSeriesPanel(view, await load(), ignored);

  // The PR views do not depend on who was active: their totals are org facts, and the parts of
  // them that are about too few people come back null (docs/mcp/DESIGN.md).
  const individuals = seesIndividuals(ctx);
  if (input.repo && REPO_VIEWS.has(input.view) && !individuals) {
    // Not the numbers of every repo under a question about one.
    return emptyPanel(input.view, REPO_FILTER_WITHHELD);
  }
  if (!PR_VIEWS.has(input.view) && (await orgViewIsHidden(since, individuals))) {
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
        : toPanel(
            'benchmarks',
            result.medians,
            [
              result.teams.hidden && 'Medians of the teams that are not hidden.',
              hiddenNote(result.teams.hidden, 'team'),
              ignored,
            ]
              .filter(Boolean)
              .join(' ') || undefined,
          );
    }
    case 'delivery':
      return panel('delivery', () => getOrgPRDeliveryStats(since), PR_COST_NOTE);
    case 'governance': {
      const oversight = await getOrgOversight(since, individuals);
      return panel('governance', async () => oversight, withheld(oversight.lowOversightShare));
    }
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
    case 'roi': {
      const summary = await getOrgRoiSummary(since, individuals);
      const note = [withheld(summary.revertedSpendUsd), PR_COST_NOTE].filter(Boolean).join(' ');
      return panel('roi', async () => summary, note);
    }
    case 'security':
      return panel('security', () => getCategoryExposure(since, individuals));
    case 'skills':
      return panel('skills', () => getSkillUsage(since, individuals));
    case 'skill_detail': {
      if (!input.kind || !input.name) {
        throw new McpToolError(
          'invalid_input',
          "skill_detail needs kind ('skill' or 'slash') and name. Take the name from the skills view.",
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
    concurrency: shownRows(concurrency).map((p) => ({
      ...p,
      day: p.day.toISOString().slice(0, 10),
    })),
    heatmap: heatmap ?? [],
    scatter,
    trends: shownRows(trends).map((p) => ({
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
    const days = rangeDays(input.range);
    const since = rangeSince(input.range);
    const routing = await getOrgModelRoutingBreakdown(since, seesIndividuals(ctx));
    const policy = (await getModelPolicies([agentType])).get(agentType);
    if (!policy) {
      throw new McpToolError(
        'not_found',
        'No price table exists for this agent, so savings cannot be estimated. Try another agent_type.',
      );
    }
    const { callCount, spendUsd } = sumRoutingSpend(
      shownRows(routing),
      agentType,
      from,
      policy.cheapCategories,
    );
    const rows = toPanel(
      'routing_source',
      shownRows(routing).filter((r) => r.agentType === agentType && r.model === from),
    );
    const hidden = hiddenRoutingNote(routing.hidden, from, policy.cheapCategories);
    if (spendUsd === null && hidden) {
      // Zeros here would say that the model cost nothing.
      throw new McpToolError('not_found', `Savings cannot be estimated. ${hidden}`);
    }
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
      rows: {
        ...rows,
        hint: ['Savings are a monthly estimate.', hidden && `Partial. ${hidden}`]
          .filter(Boolean)
          .join(' ')
          .slice(0, 200),
      },
    };
  },
);
