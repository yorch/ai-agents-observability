import { HeldRows } from '@/components/team-org/HiddenGroups';
import { ScopedTrendCharts, type TrendPeriod } from '@/components/team-org/ScopedTrendCharts';
import { ButtonLink, Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtUsd } from '@/lib/fmt';
import { type ReportDigest as Digest, formatReportDelta } from '@/lib/reporting';
import type { CostDurationPoint } from '@/lib/scatter-queries';
import { type Held, held, shownRows } from '@/lib/small-groups';
import { toolLabel } from '@/lib/tool-category-labels';
import type { ActivityHeatmapCell, ConcurrencyPoint, ScopedTrendPoint } from '@/lib/trend-queries';

function value(value: number, unit: Digest['metrics'][number]['unit']): string {
  if (unit === 'usd') {
    return fmtUsd(value);
  }
  if (unit === 'hours') {
    return `${value.toFixed(1)}h`;
  }
  if (unit === 'percent') {
    return `${value.toFixed(1)}%`;
  }
  return Math.round(value).toLocaleString();
}

export function ReportDigest({
  apiHref,
  report,
  trends = held<ScopedTrendPoint>([]),
  scatter,
  aggregateScatter = false,
  concurrency = held<ConcurrencyPoint>([]),
  heatmap = held<ActivityHeatmapCell>([]),
  drilldownHref,
  trendPeriod,
}: {
  apiHref: string;
  report: Digest;
  trends?: Held<ScopedTrendPoint>;
  scatter?: CostDurationPoint[];
  aggregateScatter?: boolean;
  concurrency?: Held<ConcurrencyPoint>;
  heatmap?: Held<ActivityHeatmapCell>;
  drilldownHref?: string | undefined;
  /** The window `trends` was queried for. */
  trendPeriod: TrendPeriod;
}) {
  const topModelCost = report.topModels.reduce((sum, row) => sum + row.costUsd, 0);
  const leadModel = report.topModels[0];
  const leadShare = topModelCost > 0 && leadModel ? leadModel.costUsd / topModelCost : 0;
  const topModels = held(report.topModels, report.hidden?.models);
  const topTools = held(report.topTools, report.hidden?.tools);
  const largestChange = report.metrics
    .map((metric) => ({ delta: metric.current - (metric.prior ?? metric.current), metric }))
    .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-2 print:hidden">
        <ButtonLink href={`${apiHref}&format=md`} size="sm" variant="secondary">
          Download Markdown
        </ButtonLink>
        <ButtonLink href={`${apiHref}&format=csv`} size="sm" variant="secondary">
          Download CSV
        </ButtonLink>
        <ButtonLink href={`${apiHref}&format=json`} size="sm" variant="secondary">
          Download JSON
        </ButtonLink>
        <ButtonLink href={`${apiHref}&format=bundle`} size="sm" variant="secondary">
          Download report bundle
        </ButtonLink>
      </div>
      <Card
        title="Period summary"
        caption={`Last ${report.period.days} days, compared with the ${report.period.days} days before.`}
      >
        <Table
          columns={[
            { label: 'Metric' },
            { align: 'right', label: 'This period' },
            { align: 'right', label: 'Previous' },
            { align: 'right', label: 'Change' },
          ]}
        >
          {report.metrics.map((metric) => (
            <Row key={metric.label}>
              <Cell>{metric.label}</Cell>
              <Cell num>{value(metric.current, metric.unit)}</Cell>
              <Cell num>{metric.prior === null ? 'Hidden' : value(metric.prior, metric.unit)}</Cell>
              <Cell num>{formatReportDelta(metric)}</Cell>
            </Row>
          ))}
        </Table>
      </Card>
      <Card
        title="Readout highlights"
        caption="The biggest change, and how much one model dominates the cost."
      >
        {largestChange?.delta ? (
          <div className="grid grid-cols-1 gap-4 text-sm md:grid-cols-2">
            <div>
              <p className="text-xs uppercase tracking-wider text-text-3">Largest movement</p>
              <p className="mt-1 text-text">
                {largestChange.metric.label}: {formatReportDelta(largestChange.metric)}
              </p>
            </div>
            <div>
              <p className="text-xs uppercase tracking-wider text-text-3">Model concentration</p>
              <p className="mt-1 text-text">
                {leadModel && topModelCost > 0
                  ? `${leadModel.model} accounts for ${(leadShare * 100).toFixed(0)}% of the cost of the ${topModels.hidden ? 'models shown' : 'top models'}.`
                  : topModels.hidden
                    ? 'Hidden to protect individuals.'
                    : 'No model cost is recorded in this period.'}
              </p>
            </div>
          </div>
        ) : (
          <p className="text-sm text-text-2">No changes are available for this period.</p>
        )}
      </Card>
      {(shownRows(trends).length > 0 || trends.hidden) && (
        <ScopedTrendCharts
          aggregateScatter={aggregateScatter}
          concurrency={concurrency}
          heatmap={heatmap}
          period={trendPeriod}
          points={trends}
          scatter={scatter ?? []}
          drilldownHref={drilldownHref}
        />
      )}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <Card title="Top models">
          <HeldRows
            empty={<CardEmpty>No model usage in this period.</CardEmpty>}
            noun="model"
            rows={topModels}
          >
            {(shown) => (
              <Table
                columns={[
                  { label: 'Model' },
                  { align: 'right', label: 'Sessions' },
                  { align: 'right', label: 'Cost' },
                ]}
              >
                {shown.map((model) => (
                  <Row key={model.model}>
                    <Cell>{model.model}</Cell>
                    <Cell num>{model.sessions.toLocaleString()}</Cell>
                    <Cell num>{fmtUsd(model.costUsd)}</Cell>
                  </Row>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>
        <Card title="Top tools">
          <HeldRows
            empty={<CardEmpty>No tool calls in this period.</CardEmpty>}
            noun="tool"
            rows={topTools}
          >
            {(shown) => (
              <Table columns={[{ label: 'Tool' }, { align: 'right', label: 'Tool calls' }]}>
                {shown.map((tool) => (
                  <Row key={tool.name}>
                    <Cell>{toolLabel(tool.name)}</Cell>
                    <Cell num>{tool.calls.toLocaleString()}</Cell>
                  </Row>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>
      </div>
      <Card title="Report notes">
        <ul className="list-disc space-y-1 pl-5 text-sm text-text-2">
          {report.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
