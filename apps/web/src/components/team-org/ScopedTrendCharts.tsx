import {
  axisMoney,
  axisPercent,
  BarChart,
  ButtonLink,
  Card,
  CardEmpty,
  Cell,
  Row,
  Table,
} from '@/components/ui';
import { fmtDayShort, fmtUsd } from '@/lib/fmt';
import type { CostDurationPoint } from '@/lib/scatter-queries';
import { type Held, held, shownRows } from '@/lib/small-groups';
import {
  type ActivityHeatmapCell,
  ALL_MODELS,
  type ConcurrencyPoint,
  type ScopedTrendPoint,
} from '@/lib/trend-queries';
import { ActivityCalendar, type TrendPeriod } from './ActivityCalendar';
import { ActivityHeatmap } from './ActivityHeatmap';
import { CostDurationScatter } from './CostDurationScatter';
import { HiddenNote } from './HiddenGroups';
import { WeeklyDigestTable } from './WeeklyDigestTable';

export type { TrendPeriod };

/** A closed table does not print, and here nothing else is in the card. */
const DATA_CARD = 'lg:col-span-2 print:has-[details:not([open])]:hidden';
const MIN_POINTS = 2;
const xTitleOf = (rows: Held<unknown>) =>
  rows.hidden ? 'Day (UTC), without hidden and inactive days' : 'Day (UTC), active days only';

function modelSeries(points: ScopedTrendPoint[]) {
  const totals = new Map<string, number>();
  for (const point of points) {
    for (const model of point.models) {
      totals.set(model.model, (totals.get(model.model) ?? 0) + model.costUsd);
    }
  }
  const models = [...totals.entries()].sort((a, b) => b[1] - a[1]).map(([model]) => model);
  return models.length <= 6 ? models : [...models.slice(0, 5), 'Other'];
}

export function ScopedTrendCharts({
  points: rows,
  scatter,
  aggregateScatter = false,
  concurrency = held<ConcurrencyPoint>([]),
  heatmap,
  drilldownHref,
  period,
  timezone = 'UTC',
}: {
  /** The window `points` was queried for. */
  period: TrendPeriod;
  points: Held<ScopedTrendPoint>;
  scatter?: CostDurationPoint[];
  aggregateScatter?: boolean;
  concurrency?: Held<ConcurrencyPoint>;
  /** Left out for a reader who does not get it (`HOURS_WITHHELD`). */
  heatmap?: ActivityHeatmapCell[] | null;
  drilldownHref?: string | undefined;
  /** IANA zone the heatmap was bucketed in; defaults to UTC. */
  timezone?: string | undefined;
}) {
  const points = shownRows(rows);
  const parallel = shownRows(concurrency);
  const models = modelSeries(points);
  const tooFew = rows.hidden ? 'shown days' : 'active days';
  const xTitle = xTitleOf(rows);
  const namedModels = new Set(models.filter((model) => model !== 'Other'));
  const enough = points.length >= MIN_POINTS;
  const chartData = points.map((point) => ({
    label: fmtDayShort(point.day),
    values: models.map((model) =>
      model === 'Other'
        ? point.models
            .filter((item) => !namedModels.has(item.model))
            .reduce((sum, item) => sum + item.costUsd, 0)
        : (point.models.find((item) => item.model === model)?.costUsd ?? 0),
    ),
  }));

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
      {scatter && (
        <div className="lg:col-span-2">
          <CostDurationScatter
            aggregate={aggregateScatter}
            points={scatter}
            drilldownHref={drilldownHref}
          />
        </div>
      )}
      <Card
        title="Daily cost"
        caption={`Cost of the sessions that started each day${models.includes(ALL_MODELS) ? '' : ', by model'}.`}
      >
        {!enough ? (
          <CardEmpty>No cost trend in this period. A trend needs at least two {tooFew}.</CardEmpty>
        ) : (
          <BarChart
            axisFormat={axisMoney}
            data={chartData}
            format={fmtUsd}
            series={models}
            xTitle={xTitle}
            yTitle="Cost (USD)"
          />
        )}
      </Card>
      <Card title="Daily sessions" caption="Sessions that started each day.">
        {!enough ? (
          <CardEmpty>
            No session trend in this period. A trend needs at least two {tooFew}.
          </CardEmpty>
        ) : (
          <BarChart
            data={points.map((point) => ({
              label: fmtDayShort(point.day),
              values: [point.sessionCount],
            }))}
            series={['Sessions']}
            format={(value) => value.toLocaleString()}
            integer
            xTitle={xTitle}
            yTitle="Sessions"
          />
        )}
      </Card>
      <Card title="Trend data" caption="The exact values behind the charts." className={DATA_CARD}>
        <HiddenNote noun="day" rows={rows} />
        {points.length === 0 ? (
          rows.hidden ? null : (
            <CardEmpty>No activity in this period.</CardEmpty>
          )
        ) : (
          <details className="text-sm text-text-2">
            <summary className="cursor-pointer text-text-3">View daily data</summary>
            <Table
              columns={[
                { label: 'Day' },
                { align: 'right', label: 'Sessions' },
                { align: 'right', label: 'Cost' },
              ]}
            >
              {points.map((point) => (
                <Row key={point.day.toISOString()}>
                  <Cell>{fmtDayShort(point.day)}</Cell>
                  <Cell num>{point.sessionCount.toLocaleString()}</Cell>
                  <Cell num>{fmtUsd(point.costUsd)}</Cell>
                </Row>
              ))}
            </Table>
          </details>
        )}
      </Card>
      <ActivityCalendar period={period} points={rows} />
      {heatmap && <ActivityHeatmap cells={heatmap} timezone={timezone} />}
      <WeeklyDigestTable className="lg:col-span-2" points={rows} />
      {drilldownHref && !scatter && (
        <ButtonLink href={drilldownHref} size="sm" variant="secondary">
          Explore sessions in this period
        </ButtonLink>
      )}
      {parallel.length > 0 ? (
        <ConcurrencyCharts rows={concurrency} />
      ) : (
        concurrency.hidden && (
          <Card title="Parallel sessions">
            <HiddenNote noun="day" rows={concurrency} />
          </Card>
        )
      )}
    </div>
  );
}

function ConcurrencyCharts({ rows }: { rows: Held<ConcurrencyPoint> }) {
  const xTitle = xTitleOf(rows);
  const empty = (text: string) => (rows.hidden ? null : <CardEmpty>{text}</CardEmpty>);
  const active = shownRows(rows).filter((point) => point.sessionCount > 0);
  const peak = Math.max(...active.map((point) => point.peakConcurrent), 0);
  return (
    <div className="grid grid-cols-1 gap-6 lg:col-span-2 lg:grid-cols-2">
      <Card title="Parallel sessions" caption="The most sessions open at the same moment, per day.">
        {active.length === 0 ? (
          empty('No parallel activity in this period.')
        ) : (
          <BarChart
            data={active.map((point) => ({
              label: fmtDayShort(point.day),
              values: [point.peakConcurrent],
            }))}
            series={['Peak parallel sessions']}
            format={(value) => value.toLocaleString()}
            integer
            xTitle={xTitle}
            yTitle="Sessions at once"
          />
        )}
        <p className="mt-3 text-xs text-text-3">
          {rows.hidden && 'Without the hidden days: '}
          {peak > 1
            ? `The highest overlap was ${peak.toLocaleString()} sessions.`
            : 'No overlapping sessions were recorded.'}
        </p>
      </Card>
      <Card
        title="Parallel share"
        caption="Share of each day's sessions that overlapped another session."
      >
        {active.length === 0 ? (
          empty('No session overlap in this period.')
        ) : (
          <BarChart
            data={active.map((point) => ({
              label: fmtDayShort(point.day),
              values: [point.parallelShare * 100],
            }))}
            series={['Sessions with overlap']}
            axisFormat={axisPercent}
            format={(value) => `${value.toFixed(0)}%`}
            xTitle={xTitle}
            yTitle="Share of sessions (%)"
          />
        )}
      </Card>
      <Card
        title="Parallel session data"
        caption="The exact values behind the charts."
        className={DATA_CARD}
      >
        <HiddenNote noun="day" rows={rows} />
        {active.length === 0 ? (
          empty('No parallel activity in this period.')
        ) : (
          <details className="text-sm text-text-2">
            <summary className="cursor-pointer text-text-3">View daily data</summary>
            <Table
              columns={[
                { label: 'Day' },
                { align: 'right', label: 'Sessions' },
                { align: 'right', label: 'Peak at once' },
                { align: 'right', label: 'Parallel sessions' },
                { align: 'right', label: 'Share' },
              ]}
            >
              {active.map((point) => (
                <Row key={point.day.toISOString()}>
                  <Cell>{fmtDayShort(point.day)}</Cell>
                  <Cell num>{point.sessionCount.toLocaleString()}</Cell>
                  <Cell num>{point.peakConcurrent.toLocaleString()}</Cell>
                  <Cell num>{point.parallelSessionCount.toLocaleString()}</Cell>
                  <Cell num>{(point.parallelShare * 100).toFixed(1)}%</Cell>
                </Row>
              ))}
            </Table>
          </details>
        )}
      </Card>
    </div>
  );
}
