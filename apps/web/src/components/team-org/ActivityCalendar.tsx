import { Card, Cell, ChartHover, cx, Row, ScrollX, Table } from '@/components/ui';
import { fmtDate, fmtDayShort, fmtUsd } from '@/lib/fmt';
import { type Held, MIN_GROUP_USERS, shownRows } from '@/lib/small-groups';
import { type ScopedTrendPoint, trendDayName } from '@/lib/trend-queries';

/** The days a view covers, as passed to the queries that produced its points. */
export type TrendPeriod = { end: Date; start: Date };

const DAY_MS = 86_400_000;
const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
/** Epoch day 0 was a Thursday. */
const mondayIndex = (epochDay: number) => (epochDay + 3) % 7;

const HIDDEN_CELL = 'rounded-sm border border-dashed border-text-3';

/** Fill strength of a day or hour cell, shared with its scale. */
export function heat(value: number, max: number): number {
  return value > 0 ? 0.2 + 0.8 * Math.sqrt(value / max) : 0.08;
}

/**
 * One day or hour. A hidden one is an outline: a pale fill would say "no sessions", and
 * there were some.
 */
export function HeatCell({
  hidden,
  max,
  name,
  sessions,
}: {
  /** Why it is hidden, when it is. */
  hidden?: string | undefined;
  max: number;
  name: string;
  sessions: number;
}) {
  return hidden ? (
    <span className={cx('h-5', HIDDEN_CELL)} data-tip={`${name}|Hidden: ${hidden}`} />
  ) : (
    <span
      className="h-5 rounded-sm bg-accent-muted"
      data-tip={`${name}|${sessions.toLocaleString()} ${sessions === 1 ? 'session' : 'sessions'}`}
      style={{ opacity: heat(sessions, max) }}
    />
  );
}

/** What a light and a dark cell stand for. */
export function HeatScale({ anyHidden = false, max }: { anyHidden?: boolean; max: number }) {
  const steps = [...new Set([0, 1, Math.round(max / 4), max])].sort((a, b) => a - b);
  return (
    <ul className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-[10px] text-text-2">
      <li className="text-text-3">Sessions</li>
      {steps.map((n) => (
        <li className="flex items-center gap-1.5" key={n}>
          <span
            aria-hidden="true"
            className="h-3 w-3 rounded-sm bg-accent-muted"
            style={{ opacity: heat(n, max) }}
          />
          {n.toLocaleString()}
        </li>
      ))}
      {anyHidden && (
        <li className="flex items-center gap-1.5">
          <span aria-hidden="true" className={cx(HIDDEN_CELL, 'h-3 w-3')} />
          hidden
        </li>
      )}
    </ul>
  );
}

/**
 * Sessions per day as weeks across and weekdays down. It draws exactly the
 * selected period: a day outside it was never queried, so showing it as
 * "0 sessions" would be a false statement.
 */
export function ActivityCalendar({
  period,
  points: rows,
}: {
  period: TrendPeriod;
  points: Held<ScopedTrendPoint>;
}) {
  const points = shownRows(rows);
  const hiddenDays = new Map(
    rows.hidden?.names.map((name) => [name, `fewer than ${MIN_GROUP_USERS} developers`]),
  );
  for (const name of rows.hidden?.others?.names ?? []) {
    hiddenDays.set(name, 'to protect another day');
  }
  const byDay = new Map(points.map((point) => [trendDayName(point.day), point]));
  const first = Math.floor(period.start.getTime() / DAY_MS);
  const last = Math.max(first, Math.floor(period.end.getTime() / DAY_MS));
  const firstMonday = first - mondayIndex(first);
  const weeks = Math.floor((last - firstMonday) / 7) + 1;
  const max = Math.max(...points.map((point) => point.sessionCount), 1);
  // "Dec 28" is about three narrow columns wide.
  const labelEvery = weeks <= 6 ? 1 : 3;

  return (
    <Card title="Activity calendar" caption="Sessions per day (UTC). Each column is a week.">
      <ChartHover>
        <ScrollX label="Activity calendar">
          <div
            className="grid gap-1 text-[10px] text-text-3"
            style={{
              gridTemplateColumns: `2rem repeat(${weeks}, minmax(${weeks <= 6 ? '2.5rem' : '1rem'}, 2.75rem))`,
            }}
            role="img"
            aria-label={`Sessions per day from ${fmtDate(new Date(first * DAY_MS))} to ${fmtDate(new Date(last * DAY_MS))}. Exact values are in the calendar data below.`}
          >
            <span />
            {Array.from({ length: weeks }, (_, week) => (
              <span
                key={week}
                className={cx(
                  'w-0 whitespace-nowrap',
                  week + 2 > weeks && weeks > 6 && 'invisible',
                )}
              >
                {week % labelEvery === 0
                  ? fmtDayShort(new Date(Math.max(first, firstMonday + week * 7) * DAY_MS))
                  : ''}
              </span>
            ))}
            {WEEKDAYS.map((weekday, row) => (
              <div className="contents" key={weekday}>
                <span className="self-center">{weekday}</span>
                {Array.from({ length: weeks }, (_, week) => {
                  const epochDay = firstMonday + week * 7 + row;
                  if (epochDay < first || epochDay > last) {
                    return <span key={epochDay} />;
                  }
                  const day = new Date(epochDay * DAY_MS);
                  const sessions = byDay.get(trendDayName(day))?.sessionCount ?? 0;
                  return (
                    <HeatCell
                      hidden={hiddenDays.get(trendDayName(day))}
                      key={epochDay}
                      max={max}
                      name={`${weekday}, ${fmtDate(day)}`}
                      sessions={sessions}
                    />
                  );
                })}
              </div>
            ))}
          </div>
        </ScrollX>
      </ChartHover>
      <HeatScale anyHidden={hiddenDays.size > 0} max={max} />
      <details className="mt-4 text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View calendar data</summary>
        <Table
          columns={[
            { label: 'Day' },
            { align: 'right', label: 'Sessions' },
            { align: 'right', label: 'Cost' },
          ]}
        >
          {points
            .filter((point) => {
              const day = Math.floor(point.day.getTime() / DAY_MS);
              return day >= first && day <= last;
            })
            .map((point) => (
              <Row key={point.day.toISOString()}>
                <Cell>{fmtDate(point.day)}</Cell>
                <Cell num>{point.sessionCount.toLocaleString()}</Cell>
                <Cell num>{fmtUsd(point.costUsd)}</Cell>
              </Row>
            ))}
        </Table>
      </details>
    </Card>
  );
}
