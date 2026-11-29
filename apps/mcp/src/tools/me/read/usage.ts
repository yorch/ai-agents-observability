import {
  getModelMix,
  getTopTools,
  getUsageSummary,
} from '@ai-agents-observability/queries/me-queries';
import { getUserOversight } from '@ai-agents-observability/queries/oversight-queries';
import { meGetUsageSummary } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { finiteOrNull, type PanelT, panel, sinceFor, text } from './shared';

/** The web page shows five; the design caps aggregates at 50. Ten is enough for a summary. */
const TOP_TOOLS = 10;

export const meGetUsageSummaryTool = defineTool(meGetUsageSummary, async (ctx, input) => {
  const since = sinceFor(input.range, ctx.now());
  const userId = ctx.principal.userId;
  const [summary, models, tools, oversight] = await Promise.all([
    getUsageSummary(userId, since),
    getModelMix(userId, since),
    getTopTools(userId, since, TOP_TOOLS),
    getUserOversight(userId, since),
  ]);

  const totals = panel(
    'totals',
    [
      { key: 'sessions', label: 'Sessions', unit: 'count' },
      { key: 'repos', label: 'Repositories', unit: 'count' },
      { key: 'cost', label: 'Cost', unit: 'usd' },
      { key: 'active_time', label: 'Active time', unit: 'ms' },
    ],
    [
      [
        summary.sessionCount,
        summary.repoCount,
        finiteOrNull(summary.totalCostUsd),
        finiteOrNull(summary.totalHours * 3_600_000),
      ],
    ],
  );

  const modelMix = panel(
    'models',
    [
      { key: 'model', label: 'Model', unit: 'text' },
      { key: 'sessions', label: 'Sessions', unit: 'count' },
      { key: 'turns', label: 'Turns', unit: 'count' },
      { key: 'cost', label: 'Cost', unit: 'usd' },
      { key: 'input_tokens', label: 'Input tokens', unit: 'tokens' },
      { key: 'output_tokens', label: 'Output tokens', unit: 'tokens' },
    ],
    models.map((m) => [
      text(m.model),
      m.sessionCount,
      m.turns,
      finiteOrNull(m.costUsd),
      Number(m.inputTokens),
      Number(m.outputTokens),
    ]),
  );

  const topTools = panel(
    'tools',
    [
      { key: 'tool', label: 'Tool', unit: 'text' },
      { key: 'calls', label: 'Calls', unit: 'count' },
    ],
    tools.map((t) => [text(t.toolName), t.callCount]),
  );

  // One row of mixed metrics, one column per metric, so each column has one unit.
  const oversightPanel = panel(
    'oversight',
    [
      { key: 'low_oversight_share', label: 'Low-oversight share', unit: 'ratio' },
      { key: 'deny_rate', label: 'Deny rate', unit: 'ratio' },
      { key: 'permission_prompts', label: 'Permission prompts', unit: 'count' },
      { key: 'permission_denials', label: 'Permission denials', unit: 'count' },
      { key: 'interrupts', label: 'Interrupts', unit: 'count' },
      { key: 'notifications', label: 'Notifications', unit: 'count' },
      { key: 'avg_response_ms', label: 'Average response', unit: 'ms' },
    ],
    [
      [
        finiteOrNull(oversight.lowOversightShare),
        finiteOrNull(oversight.denyRate),
        oversight.permissionPromptCount,
        oversight.permissionDenyCount,
        oversight.interruptCount,
        oversight.notificationCount,
        finiteOrNull(oversight.avgResponseMs),
      ],
    ],
  );

  const panels: PanelT[] = [totals, modelMix, topTools, oversightPanel];
  return { panels, range: input.range };
});
