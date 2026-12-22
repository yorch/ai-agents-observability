import { getAttributionCoverage } from '@ai-agents-observability/queries/attribution-coverage';
import { getUserEffectiveness } from '@ai-agents-observability/queries/effectiveness-queries';
import {
  getContinuitySummary,
  getMcpUsage,
  getNotificationKinds,
  getSkillSequences,
  getSkillUsage,
  getSlashCommands,
  getSubagentUsage,
  getToolPerf,
  getUserCacheSummary,
  getUserModelRouting,
} from '@ai-agents-observability/queries/insights-queries';
import { getOwnRecommendations } from '@ai-agents-observability/queries/me-read-queries';
import { type ME_INSIGHT_VIEWS, meGetInsights } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { bigString, finiteOrNull, type PanelT, panel, sinceFor, text, textOrNull } from './shared';

type InsightView = (typeof ME_INSIGHT_VIEWS)[number];

/**
 * One insights panel. Each view is one or two named reads from packages/queries, shaped into
 * a single `Panel`.
 */
export const meGetInsightsTool = defineTool(meGetInsights, async (ctx, input) =>
  viewPanel(input.view, ctx.principal.userId, sinceFor(input.range, ctx.now())),
);

async function viewPanel(view: InsightView, userId: string, since: Date): Promise<PanelT> {
  switch (view) {
    case 'skills': {
      const rows = await getSkillUsage(userId, since);
      return panel(
        view,
        [
          { key: 'skill', label: 'Skill', unit: 'text' },
          { key: 'path', label: 'Path', unit: 'text' },
          { key: 'uses', label: 'Uses', unit: 'count' },
          { key: 'sessions', label: 'Sessions', unit: 'count' },
          { key: 'attributed_cost', label: 'Attributed cost', unit: 'usd' },
          { key: 'downstream_cost', label: 'Downstream cost', unit: 'usd' },
          { key: 'avg_session_cost', label: 'Average session cost', unit: 'usd' },
        ],
        rows.map((r) => [
          text(r.skillName),
          textOrNull(r.skillPath),
          r.useCount,
          r.sessionCount,
          finiteOrNull(r.attributedCostUsd),
          finiteOrNull(r.downstreamCostUsd),
          finiteOrNull(r.avgSessionCostUsd),
        ]),
      );
    }
    case 'skill_sequences': {
      const rows = await getSkillSequences(userId, since);
      return panel(
        view,
        [
          { key: 'from_skill', label: 'From skill', unit: 'text' },
          { key: 'to_skill', label: 'To skill', unit: 'text' },
          { key: 'transitions', label: 'Transitions', unit: 'count' },
        ],
        rows.map((r) => [text(r.fromSkill), text(r.toSkill), r.transitionCount]),
      );
    }
    case 'tools': {
      const rows = await getToolPerf(userId, since);
      return panel(
        view,
        [
          { key: 'tool', label: 'Tool', unit: 'text' },
          { key: 'category', label: 'Category', unit: 'text' },
          { key: 'calls', label: 'Calls', unit: 'count' },
          { key: 'errors', label: 'Errors', unit: 'count' },
          { key: 'known_outcomes', label: 'Calls with a reported outcome', unit: 'count' },
          { key: 'denied', label: 'Denied', unit: 'count' },
          { key: 'avg_duration', label: 'Average duration', unit: 'ms' },
          { key: 'p95_duration', label: 'P95 duration', unit: 'ms' },
          { key: 'attributed_cost', label: 'Attributed cost', unit: 'usd' },
          { key: 'downstream_cost', label: 'Downstream cost', unit: 'usd' },
        ],
        rows.map((r) => [
          text(r.toolName),
          textOrNull(r.toolCategory),
          r.callCount,
          r.errorCount,
          r.knownCount,
          r.deniedCount,
          finiteOrNull(r.avgDurationMs),
          finiteOrNull(r.p95DurationMs),
          finiteOrNull(r.attributedCostUsd),
          finiteOrNull(r.downstreamCostUsd),
        ]),
      );
    }
    case 'mcp': {
      const rows = await getMcpUsage(userId, since);
      return panel(
        view,
        [
          { key: 'server', label: 'MCP server', unit: 'text' },
          { key: 'tool', label: 'Tool', unit: 'text' },
          { key: 'calls', label: 'Calls', unit: 'count' },
          { key: 'errors', label: 'Errors', unit: 'count' },
          { key: 'known_outcomes', label: 'Calls with a reported outcome', unit: 'count' },
          { key: 'avg_duration', label: 'Average duration', unit: 'ms' },
        ],
        rows.map((r) => [
          text(r.mcpServer),
          textOrNull(r.mcpTool),
          r.callCount,
          r.errorCount,
          r.knownCount,
          finiteOrNull(r.avgDurationMs),
        ]),
      );
    }
    case 'models': {
      const rows = await getUserModelRouting(userId, since);
      return panel(
        view,
        [
          { key: 'agent', label: 'Agent', unit: 'text' },
          { key: 'model', label: 'Model', unit: 'text' },
          { key: 'category', label: 'Tool category', unit: 'text' },
          { key: 'calls', label: 'Calls', unit: 'count' },
          { key: 'attributed_cost', label: 'Attributed cost', unit: 'usd' },
        ],
        rows.map((r) => [
          r.agentType,
          text(r.model),
          text(r.toolCategory),
          r.callCount,
          finiteOrNull(r.attributedCostUsd),
        ]),
      );
    }
    case 'continuity': {
      const r = await getContinuitySummary(userId, since);
      return panel(
        view,
        [
          { key: 'sessions', label: 'Sessions', unit: 'count' },
          { key: 'resumed', label: 'Resumed sessions', unit: 'count' },
          { key: 'with_reset', label: 'Sessions with a reset', unit: 'count' },
          { key: 'compactions', label: 'Compactions', unit: 'count' },
          { key: 'clears', label: 'Clears', unit: 'count' },
        ],
        [
          [
            r.sessionCount,
            r.resumedSessions,
            r.sessionsWithReset,
            r.totalCompactions,
            r.totalClears,
          ],
        ],
      );
    }
    case 'cache': {
      const r = await getUserCacheSummary(userId, since);
      const inputTokens = Number(r.totalInputTokens);
      return panel(
        view,
        [
          { key: 'sessions', label: 'Sessions', unit: 'count' },
          { key: 'input_tokens', label: 'Input tokens', unit: 'tokens' },
          { key: 'cache_read_tokens', label: 'Cache read tokens', unit: 'tokens' },
          { key: 'cache_read_ratio', label: 'Cache read share of input', unit: 'ratio' },
        ],
        [
          [
            r.sessionCount,
            bigString(r.totalInputTokens),
            bigString(r.totalCacheReadTokens),
            inputTokens > 0 ? finiteOrNull(Number(r.totalCacheReadTokens) / inputTokens) : null,
          ],
        ],
      );
    }
    case 'slash_commands': {
      const rows = await getSlashCommands(userId, since);
      return panel(
        view,
        [
          { key: 'command', label: 'Command', unit: 'text' },
          { key: 'uses', label: 'Uses', unit: 'count' },
        ],
        rows.map((r) => [text(r.command), r.useCount]),
      );
    }
    case 'subagents': {
      const rows = await getSubagentUsage(userId, since);
      return panel(
        view,
        [
          { key: 'subagent', label: 'Subagent', unit: 'text' },
          { key: 'uses', label: 'Uses', unit: 'count' },
          { key: 'attributed_cost', label: 'Attributed cost', unit: 'usd' },
          { key: 'downstream_cost', label: 'Downstream cost', unit: 'usd' },
        ],
        rows.map((r) => [
          text(r.subagentType),
          r.useCount,
          finiteOrNull(r.attributedCostUsd),
          finiteOrNull(r.downstreamCostUsd),
        ]),
      );
    }
    case 'notifications': {
      const rows = await getNotificationKinds(userId, since);
      return panel(
        view,
        [
          { key: 'kind', label: 'Notification kind', unit: 'text' },
          { key: 'count', label: 'Count', unit: 'count' },
        ],
        rows.map((r) => [text(r.kind), r.count]),
      );
    }
    case 'attribution': {
      const r = await getAttributionCoverage([userId], since);
      return panel(
        view,
        [
          { key: 'total_sessions', label: 'Sessions', unit: 'count' },
          { key: 'linked_sessions', label: 'Sessions with turn-linked events', unit: 'count' },
          { key: 'ratio', label: 'Coverage', unit: 'ratio' },
        ],
        [[r.totalSessions, r.linkedSessions, finiteOrNull(r.ratio)]],
      );
    }
    case 'effectiveness': {
      const r = await getUserEffectiveness(userId, { since });
      const rows: PanelT['rows'] = [['scored_sessions', r.scoredSessionCount, null]];
      for (const [driver, value] of Object.entries(r.sources)) {
        rows.push([`friction_source:${driver}`, finiteOrNull(value), null]);
      }
      for (const [shape, count] of Object.entries(r.shapeHistogram)) {
        rows.push([`shape:${shape}`, null, count]);
      }
      return {
        ...panel(
          view,
          [
            { key: 'key', label: 'Key', unit: 'text' },
            { key: 'friction', label: 'Mean friction contribution', unit: 'score' },
            { key: 'sessions', label: 'Sessions', unit: 'count' },
          ],
          rows,
        ),
        series: [
          {
            name: 'friction_trend',
            points: r.trend.map((p) => ({ x: p.date, y: finiteOrNull(p.frictionScore) })),
          },
        ],
      };
    }
    case 'recommendations': {
      const recs = await getOwnRecommendations(userId, since);
      return panel(
        view,
        [
          { key: 'severity', label: 'Severity', unit: 'text' },
          { key: 'title', label: 'Title', unit: 'text' },
          { key: 'detail', label: 'Detail', unit: 'text' },
        ],
        recs.map((r) => [r.severity, text(r.title), text(r.detail)]),
      );
    }
  }
}
