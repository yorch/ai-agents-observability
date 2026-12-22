import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtDayShort, fmtUsd } from '@/lib/fmt';
import type { ScopedTrendPoint } from '@/lib/trend-queries';
import { completeWeeks } from '@/lib/weekly-digest';

const day = (iso: string) => fmtDayShort(new Date(iso));

/** Weekly digest uses complete Monday–Sunday UTC weeks, avoiding partial-week noise. */
export function WeeklyDigestTable({
  className,
  points,
}: {
  className?: string;
  points: ScopedTrendPoint[];
}) {
  const rows = completeWeeks(points);
  return (
    <Card className={className} title="Weekly digest" caption="Complete Monday–Sunday weeks · UTC">
      {rows.length === 0 ? (
        <CardEmpty>No complete week in this period.</CardEmpty>
      ) : (
        <Table
          columns={[
            { label: 'Week' },
            { align: 'right', label: 'Sessions' },
            { align: 'right', label: 'Cost' },
            { label: 'Peak day' },
          ]}
        >
          {rows.map((week) => (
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
    </Card>
  );
}
