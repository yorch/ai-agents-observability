import { getUserCostDuration } from '@ai-agents-observability/queries/scatter-queries';
import {
  getUserActivityHeatmap,
  getUserConcurrency,
  getUserTrends,
} from '@ai-agents-observability/queries/trend-queries';
import { meGetTrends } from '@ai-agents-observability/schemas';

import { defineTool } from '../../registry';
import { day, finiteOrNull, panel, sinceFor } from './shared';

export const meGetTrendsTool = defineTool(meGetTrends, async (ctx, input) => {
  const now = ctx.now();
  const since = sinceFor(input.range, now);
  const userId = ctx.principal.userId;
  // Optional filters are passed only when set (exactOptionalPropertyTypes).
  const repoOpts = input.repo === undefined ? {} : { repo: input.repo };

  switch (input.view) {
    case 'trends': {
      const points = await getUserTrends(userId, since, repoOpts);
      return panel(
        'trends',
        [
          { key: 'day', label: 'Day', unit: 'date' },
          { key: 'cost', label: 'Cost', unit: 'usd' },
          { key: 'sessions', label: 'Sessions', unit: 'count' },
        ],
        points.map((p) => [day(p.day), finiteOrNull(p.costUsd), p.sessionCount]),
      );
    }
    case 'concurrency': {
      const points = await getUserConcurrency(userId, since, repoOpts);
      return panel(
        'concurrency',
        [
          { key: 'day', label: 'Day', unit: 'date' },
          { key: 'sessions', label: 'Sessions', unit: 'count' },
          { key: 'peak_concurrent', label: 'Peak concurrent', unit: 'count' },
          { key: 'parallel_sessions', label: 'Parallel sessions', unit: 'count' },
          { key: 'parallel_share', label: 'Parallel share', unit: 'ratio' },
        ],
        points.map((p) => [
          day(p.day),
          p.sessionCount,
          p.peakConcurrent,
          p.parallelSessionCount,
          finiteOrNull(p.parallelShare),
        ]),
      );
    }
    case 'heatmap': {
      const cells = await getUserActivityHeatmap(userId, since, now, 'UTC', input.repo);
      return panel(
        'heatmap',
        [
          { key: 'day_of_week', label: 'Day of week (0 = Sunday)', unit: 'count' },
          { key: 'hour', label: 'Hour (UTC)', unit: 'count' },
          { key: 'cost', label: 'Cost', unit: 'usd' },
          { key: 'sessions', label: 'Sessions', unit: 'count' },
        ],
        cells.map((c) => [c.dayOfWeek, c.hour, finiteOrNull(c.costUsd), c.sessionCount]),
      );
    }
    case 'cost_duration': {
      const points = await getUserCostDuration(userId, since, { until: now, ...repoOpts });
      return panel(
        'cost_duration',
        [
          { key: 'cost', label: 'Cost', unit: 'usd' },
          { key: 'duration', label: 'Duration', unit: 'ms' },
          { key: 'sessions', label: 'Sessions', unit: 'count' },
        ],
        points.map((p) => [
          finiteOrNull(p.costUsd),
          finiteOrNull(p.durationSeconds * 1000),
          p.sessionCount,
        ]),
      );
    }
  }
});
