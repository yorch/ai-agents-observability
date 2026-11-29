import { reportCsv, reportMarkdown } from '@ai-agents-observability/queries/reporting';
import { getMyReport } from '@ai-agents-observability/queries/reporting-queries';
import { meGetReport } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { finiteOrNull, type PanelT, panel, RANGE_DAYS, text } from './shared';

export const meGetReportTool = defineTool(meGetReport, async (ctx, input) => {
  const digest = await getMyReport(ctx.principal.userId, RANGE_DAYS[input.range]);

  if (input.format === 'md') {
    return { format: 'md' as const, range: input.range, text: text(reportMarkdown(digest)) };
  }
  if (input.format === 'csv') {
    return { format: 'csv' as const, range: input.range, text: text(reportCsv(digest)) };
  }

  // The metrics mix units (counts, hours, percent, USD), and a panel has one unit per column,
  // so the unit is a column of its own and the values are plain numbers beside it.
  const metrics: PanelT = panel(
    'metrics',
    [
      { key: 'metric', label: 'Metric', unit: 'text' },
      { key: 'unit', label: 'Unit', unit: 'text' },
      { key: 'current', label: 'Current', unit: 'text' },
      { key: 'prior', label: 'Prior period', unit: 'text' },
    ],
    digest.metrics.map((m) => [
      text(m.label),
      m.unit,
      finiteOrNull(m.current),
      finiteOrNull(m.prior),
    ]),
  );
  const models: PanelT = panel(
    'top_models',
    [
      { key: 'model', label: 'Model', unit: 'text' },
      { key: 'sessions', label: 'Sessions', unit: 'count' },
      { key: 'cost', label: 'Cost', unit: 'usd' },
    ],
    digest.topModels.map((m) => [text(m.model), m.sessions, finiteOrNull(m.costUsd)]),
  );
  const tools: PanelT = panel(
    'top_tools',
    [
      { key: 'tool', label: 'Tool', unit: 'text' },
      { key: 'calls', label: 'Calls', unit: 'count' },
    ],
    digest.topTools.map((t) => [text(t.name), t.calls]),
  );

  return { format: 'json' as const, json: [metrics, models, tools], range: input.range };
});
