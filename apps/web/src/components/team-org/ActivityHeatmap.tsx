import { Card, CardEmpty, Cell, ChartHover, Row, ScrollX, Table } from '@/components/ui';
import { fmtUsd } from '@/lib/fmt';
import type { ActivityHeatmapCell } from '@/lib/trend-queries';
import { HeatScale, heat } from './ActivityCalendar';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
/** Rows start on Monday, like the calendar; the values are the query's day numbers. */
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0];
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function labelHour(hour: number): string {
  return `${String(hour).padStart(2, '0')}:00`;
}

/** A weekday/hour activity map with an exact-data fallback for accessibility. */
export function ActivityHeatmap({
  cells,
  timezone = 'UTC',
}: {
  cells: ActivityHeatmapCell[];
  timezone?: string | undefined;
}) {
  const bySlot = new Map(cells.map((cell) => [`${cell.dayOfWeek}:${cell.hour}`, cell]));
  const max = Math.max(...cells.map((cell) => cell.sessionCount), 1);
  return (
    <Card
      title="Activity by hour"
      caption={`Sessions by the weekday and hour they started (${timezone}).`}
    >
      {cells.length === 0 ? (
        <CardEmpty>No hourly activity in this period.</CardEmpty>
      ) : (
        <>
          <ChartHover>
            <ScrollX label="Activity by hour">
              <div
                className="grid min-w-[480px] gap-0.5 text-[10px] text-text-3"
                style={{ gridTemplateColumns: '2.5rem repeat(24, minmax(0, 1fr))' }}
                role="img"
                aria-label={`Session count by weekday and hour, ${timezone}. Exact values are in the hourly data below.`}
              >
                <span />
                {HOURS.map((hour) => (
                  <span className="w-0 whitespace-nowrap" key={hour}>
                    {hour % 3 === 0 ? labelHour(hour) : ''}
                  </span>
                ))}
                {DAY_ORDER.map((dayOfWeek) => (
                  <div className="contents" key={dayOfWeek}>
                    <span className="self-center">{DAYS[dayOfWeek]}</span>
                    {HOURS.map((hour) => {
                      const sessions = bySlot.get(`${dayOfWeek}:${hour}`)?.sessionCount ?? 0;
                      return (
                        <span
                          className="h-5 rounded-sm bg-accent-muted"
                          data-tip={`${DAYS[dayOfWeek]} ${labelHour(hour)}|${sessions.toLocaleString()} ${sessions === 1 ? 'session' : 'sessions'}`}
                          key={hour}
                          style={{ opacity: heat(sessions, max) }}
                        />
                      );
                    })}
                  </div>
                ))}
              </div>
            </ScrollX>
          </ChartHover>
          <HeatScale max={max} />
          <details className="mt-4 text-sm text-text-2">
            <summary className="cursor-pointer text-text-3">View hourly data</summary>
            <Table
              columns={[
                { label: 'Day and hour' },
                { align: 'right', label: 'Sessions' },
                { align: 'right', label: 'Cost' },
              ]}
            >
              {cells.map((cell) => (
                <Row key={`${cell.dayOfWeek}:${cell.hour}`}>
                  <Cell>
                    {DAYS[cell.dayOfWeek]} {labelHour(cell.hour)} {timezone}
                  </Cell>
                  <Cell num>{cell.sessionCount.toLocaleString()}</Cell>
                  <Cell num>{fmtUsd(cell.costUsd)}</Cell>
                </Row>
              ))}
            </Table>
          </details>
        </>
      )}
    </Card>
  );
}
