import { getModelMix, getTopTools, getUsageSummary } from './me-queries';
import {
  getCostByModel,
  getOrgSummaryWithDelta,
  getOrgTopTools,
  orgViewIsHidden,
} from './org-queries';
import type { ReportDigest } from './reporting';
import { getOrgCostDuration } from './scatter-queries';
import { held, hiddenNote, shownRows, VIEW_HIDDEN } from './small-groups';
import { getTeamModelMix, getTeamSummaryWithDelta, getTeamTopTools } from './team-queries';
import { daysAgo } from './time';
import {
  type ConcurrencyPoint,
  getOrgActivityHeatmap,
  getOrgConcurrency,
  getOrgTrends,
  HOURS_WITHHELD,
  type ScopedTrendPoint,
} from './trend-queries';

const date = (value: Date) => value.toISOString().slice(0, 10);

function windowFor(days: number): { end: Date; priorStart: Date; start: Date } {
  const end = new Date();
  const start = daysAgo(days);
  return { end, priorStart: daysAgo(days * 2), start };
}

function base(
  scope: ReportDigest['scope'],
  days: number,
): Pick<ReportDigest, 'generatedAt' | 'notes' | 'period' | 'scope'> {
  const window = windowFor(days);
  return {
    generatedAt: new Date().toISOString(),
    notes: [
      'Only interactive runs are included.',
      'Costs are telemetry-derived and may differ from invoiced vendor spend.',
    ],
    period: { days, end: date(window.end), start: date(window.start) },
    scope,
  };
}

export async function getMyReport(userId: string, days: number): Promise<ReportDigest> {
  const { priorStart, start } = windowFor(days);
  const [current, prior, models, tools] = await Promise.all([
    getUsageSummary(userId, start),
    getUsageSummary(userId, priorStart, start),
    getModelMix(userId, start),
    getTopTools(userId, start, 5),
  ]);
  return {
    ...base({ label: 'My', type: 'me' }, days),
    metrics: [
      { current: current.totalCostUsd, label: 'Cost', prior: prior.totalCostUsd, unit: 'usd' },
      {
        current: current.sessionCount,
        label: 'Sessions',
        prior: prior.sessionCount,
        unit: 'count',
      },
      { current: current.totalHours, label: 'Active time', prior: prior.totalHours, unit: 'hours' },
      { current: current.repoCount, label: 'Repositories', prior: prior.repoCount, unit: 'count' },
    ],
    topModels: models.slice(0, 5).map((model) => ({
      costUsd: model.costUsd,
      model: model.model,
      sessions: model.sessionCount,
    })),
    topTools: tools.map((tool) => ({ calls: tool.callCount, name: tool.toolName })),
  };
}

export async function getTeamReport(input: {
  days: number;
  teamLabel: string;
  visibleIds: string[];
}): Promise<ReportDigest> {
  const { start } = windowFor(input.days);
  const [{ current, prior }, models, tools] = await Promise.all([
    getTeamSummaryWithDelta(input.days, input.visibleIds),
    getTeamModelMix(start, input.visibleIds),
    getTeamTopTools(start, input.visibleIds, 5),
  ]);
  return {
    ...base({ label: input.teamLabel, type: 'team' }, input.days),
    metrics: [
      {
        current: current.totalCostUsd,
        label: 'Cost',
        prior: prior.totalCostUsd,
        unit: 'usd',
      },
      {
        current: current.sessionCount,
        label: 'Sessions',
        prior: prior.sessionCount,
        unit: 'count',
      },
      {
        current: current.totalHours,
        label: 'Active time',
        prior: prior.totalHours,
        unit: 'hours',
      },
      {
        current: current.activeMembers,
        label: 'Active members',
        prior: prior.activeMembers,
        unit: 'count',
      },
      {
        current: current.cacheHitRate,
        label: 'Cache hit rate',
        prior: prior.cacheHitRate,
        unit: 'percent',
      },
    ],
    notes: [
      ...base({ label: input.teamLabel, type: 'team' }, input.days).notes,
      'Aggregate only; members who opt out of team metadata sharing are excluded.',
    ],
    topModels: models.slice(0, 5).map((model) => ({
      costUsd: model.costUsd,
      model: model.model,
      sessions: model.sessionCount,
    })),
    topTools: tools.map((tool) => ({ calls: tool.callCount, name: tool.toolName })),
  };
}

export async function getOrgReport(
  days: number,
  canViewIndividuals: boolean,
): Promise<ReportDigest> {
  const { start } = windowFor(days);
  const common = base({ label: 'Organization', type: 'org' }, days);
  if (await orgViewIsHidden(start, canViewIndividuals)) {
    return { ...common, metrics: [], notes: [VIEW_HIDDEN], topModels: [], topTools: [] };
  }
  const [{ current, prior }, models, tools] = await Promise.all([
    getOrgSummaryWithDelta(days, canViewIndividuals),
    getCostByModel(start, canViewIndividuals),
    getOrgTopTools(start, canViewIndividuals, 5),
  ]);
  return {
    ...common,
    metrics: [
      {
        current: current.totalCostUsd,
        label: 'Cost',
        prior: prior?.totalCostUsd ?? null,
        unit: 'usd',
      },
      {
        current: current.sessionCount,
        label: 'Sessions',
        prior: prior?.sessionCount ?? null,
        unit: 'count',
      },
      {
        current: current.totalHours,
        label: 'Active time',
        prior: prior?.totalHours ?? null,
        unit: 'hours',
      },
      {
        current: current.activeUsers,
        label: 'Active developers',
        prior: prior?.activeUsers ?? null,
        unit: 'count',
      },
      {
        current: current.cacheHitRate,
        label: 'Cache hit rate',
        prior: prior?.cacheHitRate ?? null,
        unit: 'percent',
      },
    ],
    notes: [
      ...common.notes,
      'Aggregate only; users who opt out of organization metadata sharing are excluded.',
      ...[
        prior ? null : 'Prior period hidden to protect individuals.',
        hiddenNote(models.hidden, 'model'),
        hiddenNote(tools.hidden, 'tool'),
      ].filter((note) => note !== null),
    ],
    ...((models.hidden || tools.hidden) && {
      hidden: {
        ...(models.hidden && { models: models.hidden }),
        ...(tools.hidden && { tools: tools.hidden }),
      },
    }),
    topModels: shownRows(models)
      .slice(0, 5)
      .map((model) => ({
        costUsd: model.costUsd,
        model: model.model,
        sessions: model.sessionCount,
      })),
    topTools: shownRows(tools).map((tool) => ({ calls: tool.callCount, name: tool.toolName })),
  };
}

/**
 * The daily series behind the org report's charts, for the page, the download and MCP.
 * `heatmap` is null for a viewer of totals.
 */
export async function getOrgReportAnalytics(days: number, canViewIndividuals: boolean) {
  const since = daysAgo(days);
  const until = new Date();
  if (await orgViewIsHidden(since, canViewIndividuals)) {
    return {
      concurrency: held<ConcurrencyPoint>([]),
      heatmap: null,
      notes: [],
      scatter: [],
      trends: held<ScopedTrendPoint>([]),
    };
  }
  const [trends, scatter, concurrency, heatmap] = await Promise.all([
    getOrgTrends(since, canViewIndividuals, { until }),
    getOrgCostDuration(since, canViewIndividuals, { until }),
    getOrgConcurrency(since, canViewIndividuals, { until }),
    getOrgActivityHeatmap(since, canViewIndividuals, until, 'UTC', undefined),
  ]);
  const notes = [
    hiddenNote(trends.hidden, 'day'),
    concurrency.hidden ? `Parallel sessions: ${hiddenNote(concurrency.hidden, 'day')}` : null,
    heatmap ? null : HOURS_WITHHELD,
  ].filter((note) => note !== null);
  return { concurrency, heatmap, notes, scatter, trends };
}
