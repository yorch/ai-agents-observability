import Link from 'next/link';
import {
  axisMoney,
  Card,
  CardEmpty,
  Cell,
  ChartHover,
  cx,
  Row,
  ScrollX,
  Table,
} from '@/components/ui';
import { axisTicks, niceMax } from '@/components/ui/chart/scale';
import { fmtDurationSec, fmtUsd, fmtUsdSession } from '@/lib/fmt';
import type { CostDurationPoint, ScatterPoints } from '@/lib/scatter-queries';

/** Clock-style bucket edge: 300 -> "5m", 5400 -> "1h 30m". Aggregate edges are whole minutes. */
function fmtEdge(seconds: number): string {
  if (seconds === 0) {
    return '0';
  }
  const m = Math.round(seconds / 60);
  if (m < 60) {
    return `${m}m`;
  }
  return m % 60 === 0 ? `${m / 60}h` : `${Math.floor(m / 60)}h ${m % 60}m`;
}

/** Gaps between duration gridlines that read as clock time. */
const DURATION_STEPS_S = [60, 300, 600, 900, 1800, 3600, 7200, 14_400, 28_800, 43_200, 86_400];
const MAX_DURATION_TICKS = 4;

/** Duration gridlines: at most four steps, each a round clock time. */
export function durationTicks(maxSeconds: number): number[] {
  const step =
    DURATION_STEPS_S.find((s) => maxSeconds / s <= MAX_DURATION_TICKS) ??
    Math.ceil(maxSeconds / MAX_DURATION_TICKS / 86_400) * 86_400;
  return Array.from({ length: Math.ceil(maxSeconds / step) + 1 }, (_, i) => i * step);
}

const MIN_DOT_PX = 12;
const MAX_DOT_PX = 30;

/** Aggregate buckets are labelled by their range, never a lone edge that reads as an exact value. */
function bucketLabels(point: CostDurationPoint, aggregate: boolean) {
  if (!aggregate || !point.durationStepSeconds || !point.costStepUsd) {
    return {
      cost: fmtUsdSession(point.costUsd),
      duration: fmtDurationSec(point.durationSeconds),
    };
  }
  return {
    cost: `${fmtUsd(point.costUsd)}\u2013${fmtUsd(point.costUsd + point.costStepUsd)}`,
    duration: `${fmtEdge(point.durationSeconds)}\u2013${fmtEdge(point.durationSeconds + point.durationStepSeconds)}`,
  };
}

export function CostDurationScatter({
  points,
  aggregate = false,
  drilldownHref,
}: {
  points: CostDurationPoint[] | ScatterPoints;
  aggregate?: boolean;
  drilldownHref?: string | undefined;
}) {
  const suppressed = aggregate ? ((points as ScatterPoints).suppressedSessions ?? 0) : 0;
  const suppressedNote =
    suppressed > 0
      ? ` \u00b7 ${suppressed.toLocaleString()} ${suppressed === 1 ? 'session' : 'sessions'} in sparse buckets (fewer than 3) not shown`
      : '';
  if (points.length === 0) {
    return (
      <Card title="Cost vs duration" caption={`Finished sessions in this period${suppressedNote}`}>
        <CardEmpty>
          {suppressed > 0
            ? 'No bucket has enough sessions to show without identifying an individual.'
            : 'No finished sessions in this period.'}
        </CardEmpty>
      </Card>
    );
  }
  const costTop = (p: CostDurationPoint) => p.costUsd + (aggregate ? (p.costStepUsd ?? 0) : 0);
  const durTop = (p: CostDurationPoint) =>
    p.durationSeconds + (aggregate ? (p.durationStepSeconds ?? 0) : 0);
  const maxCost = niceMax(Math.max(...points.map(costTop), 0.001));
  const costTicks = axisTicks(maxCost);
  const xTicks = durationTicks(Math.max(...points.map(durTop), 60));
  const maxDuration = xTicks[xTicks.length - 1] ?? 60;
  const maxCount = Math.max(...points.map((p) => p.sessionCount), 1);
  return (
    <Card
      title="Cost vs duration"
      caption={
        aggregate
          ? `Finished sessions, grouped by cost and duration. The number in a circle is how many sessions it stands for${suppressedNote}`
          : 'Each dot is one finished session. Higher dots cost more; dots farther right ran longer.'
      }
    >
      <ChartHover>
        <p className="mb-3 text-[10px] text-text-3">Cost (USD)</p>
        <ScrollX label="Cost vs duration">
          {/* On a phone the plot scrolls: squeezed, neighbouring circles cover each other's number. */}
          <div className={cx('pt-4 pb-6', aggregate && 'min-w-[40rem]')}>
            {/* biome-ignore lint/a11y/useSemanticElements: a chart is not a form fieldset */}
            <div
              className="relative mr-4 ml-12 h-64 border-b border-l border-border"
              // A group, not an img: an img's children are presentational, and the
              // marks inside are keyboard stops.
              role="group"
              aria-label="Scatter plot of session cost against duration"
            >
              {costTicks.map((tick) => (
                <div
                  aria-hidden="true"
                  className="absolute inset-x-0 border-t border-grid"
                  key={tick}
                  style={{ bottom: `${(tick / maxCost) * 100}%` }}
                >
                  <span className="absolute top-0 -left-2 -translate-x-full -translate-y-1/2 font-mono text-[10px] text-text-3">
                    {axisMoney(tick)}
                  </span>
                </div>
              ))}
              {xTicks.map((tick) => (
                <div
                  aria-hidden="true"
                  className="absolute inset-y-0 border-l border-grid"
                  key={tick}
                  style={{ left: `${(tick / maxDuration) * 100}%` }}
                >
                  <span className="absolute top-full left-0 mt-1.5 -translate-x-1/2 whitespace-nowrap font-mono text-[10px] text-text-3">
                    {fmtEdge(tick)}
                  </span>
                </div>
              ))}
              {points.map((point, index) => {
                // Aggregate marks sit at the middle of the range they stand for.
                const left =
                  ((point.durationSeconds +
                    (aggregate ? (point.durationStepSeconds ?? 0) / 2 : 0)) /
                    maxDuration) *
                  100;
                const bottom =
                  ((point.costUsd + (aggregate ? (point.costStepUsd ?? 0) / 2 : 0)) / maxCost) *
                  100;
                const text = bucketLabels(point, aggregate);
                // Area, not width, carries the count.
                const size = aggregate
                  ? Math.max(MIN_DOT_PX, MAX_DOT_PX * Math.sqrt(point.sessionCount / maxCount))
                  : MIN_DOT_PX;
                const label = `${text.duration} · ${text.cost}${point.sessionCount > 1 ? ` · ${point.sessionCount} sessions` : ''}`;
                return (
                  <span
                    key={`${point.durationSeconds}-${point.costUsd}-${index}`}
                    role="img"
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: chart marks need keyboard tooltip parity
                    tabIndex={0}
                    aria-label={label}
                    data-tip={`${text.duration}|${text.cost}${point.sessionCount > 1 ? ` (${point.sessionCount})` : ''}`}
                    className={cx(
                      'absolute flex -translate-x-1/2 translate-y-1/2 items-center justify-center rounded-full border border-accent outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent',
                      aggregate ? 'bg-surface font-mono text-[10px] text-text' : 'bg-accent/60',
                    )}
                    style={{ bottom: `${bottom}%`, height: size, left: `${left}%`, width: size }}
                  >
                    {aggregate && size >= 18 ? point.sessionCount : null}
                  </span>
                );
              })}
            </div>
          </div>
        </ScrollX>
      </ChartHover>
      <p className="text-center text-[10px] text-text-3">Duration</p>
      <details className="mt-4 text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View scatter data</summary>
        <Table
          columns={[
            { label: aggregate ? 'Duration bucket' : 'Duration' },
            { align: 'right', label: aggregate ? 'Cost bucket' : 'Cost' },
            { align: 'right', label: 'Sessions' },
          ]}
        >
          {points.map((point, index) => (
            <Row key={`${point.durationSeconds}-${point.costUsd}-${index}`}>
              <Cell>{bucketLabels(point, aggregate).duration}</Cell>
              <Cell num>{bucketLabels(point, aggregate).cost}</Cell>
              <Cell num>{point.sessionCount.toLocaleString()}</Cell>
            </Row>
          ))}
        </Table>
      </details>
      {drilldownHref && (
        <Link className="mt-3 inline-block text-sm text-accent underline" href={drilldownHref}>
          Explore matching sessions
        </Link>
      )}
    </Card>
  );
}
