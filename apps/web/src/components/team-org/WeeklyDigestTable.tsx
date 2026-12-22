import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtDayShort, fmtUsd } from '@/lib/fmt';
import { type Held, held, shownRows } from '@/lib/small-groups';
import type { ScopedTrendPoint } from '@/lib/trend-queries';
import { completeWeeks } from '@/lib/weekly-digest';
import { HeldRows } from './HiddenGroups';

const day = (iso: string) => fmtDayShort(new Date(iso));

/** Weekly digest uses complete Monday–Sunday UTC weeks, avoiding partial-week noise. */
export function WeeklyDigestTable({
  className,
  points,
}: {
  className?: string;
  points: Held<ScopedTrendPoint>;
}) {
  const rows = completeWeeks(shownRows(points));
  return (
    <Card
      className={className}
      title="Weekly digest"
      caption={`Complete Monday–Sunday weeks · UTC.${points.hidden ? ' Hidden days are not counted, so a week can have had more.' : ''}`}
    >
      <HeldRows
        empty={<CardEmpty>No complete week in this period.</CardEmpty>}
        noun="day"
        rows={held(rows, points.hidden)}
      >
        {(shown) => (
          <Table
            columns={[
              { label: 'Week' },
              { align: 'right', label: 'Sessions' },
              { align: 'right', label: 'Cost' },
              { label: 'Peak day' },
            ]}
          >
            {shown.map((week) => (
              <Row key={week.start}>
                <Cell>
                  {day(week.start)} – {day(week.end)}
                </Cell>
                <Cell num>{week.sessions.toLocaleString()}</Cell>
                <Cell num>{fmtUsd(week.costUsd)}</Cell>
                <Cell>{day(week.peak)}</Cell>
              </Row>
            ))}
          </Table>
        )}
      </HeldRows>
    </Card>
  );
}
