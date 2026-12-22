import { BarChart, Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtDate, fmtDayShort } from '@/lib/fmt';
import type { Held } from '@/lib/small-groups';
import { HeldRows } from './HiddenGroups';

/** Daily invocations of a skill or command, on the four skill pages. */
export function DailyTrendBars({
  points,
  title = 'Daily invocations',
}: {
  points: Held<{ day: Date; invocationCount: number }>;
  title?: string;
}) {
  return (
    <Card
      title={title}
      caption="Days without an invocation are left out."
      contentClassName="space-y-3"
    >
      <HeldRows empty={<CardEmpty>No activity in this period.</CardEmpty>} noun="day" rows={points}>
        {(shown) => (
          <>
            <BarChart
              data={shown.map((p) => ({ label: fmtDayShort(p.day), values: [p.invocationCount] }))}
              format={(v) => v.toLocaleString()}
              integer
              series={['Invocations']}
              xTitle="Day (UTC)"
              yTitle="Invocations"
            />
            <details className="mt-4 text-sm text-text-2">
              <summary className="cursor-pointer text-text-3">View chart data</summary>
              <Table columns={[{ label: 'Day' }, { align: 'right', label: 'Invocations' }]}>
                {shown.map((p) => (
                  <Row key={p.day.toISOString()}>
                    <Cell>{fmtDate(p.day)}</Cell>
                    <Cell num>{p.invocationCount.toLocaleString()}</Cell>
                  </Row>
                ))}
              </Table>
            </details>
          </>
        )}
      </HeldRows>
    </Card>
  );
}
