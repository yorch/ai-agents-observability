import { BarChart, Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtDate, fmtDayShort } from '@/lib/fmt';

/** Daily invocations of a skill or command, on the four skill pages. */
export function DailyTrendBars({
  points,
  title = 'Daily invocations',
}: {
  points: { count: number; day: Date }[];
  title?: string;
}) {
  if (points.length === 0) {
    return (
      <Card title={title}>
        <CardEmpty>No activity in this period.</CardEmpty>
      </Card>
    );
  }

  return (
    <Card title={title} caption="Days without an invocation are left out.">
      <BarChart
        data={points.map((p) => ({ label: fmtDayShort(p.day), values: [p.count] }))}
        format={(v) => v.toLocaleString()}
        integer
        series={['Invocations']}
        xTitle="Day (UTC)"
        yTitle="Invocations"
      />
      <details className="mt-4 text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View chart data</summary>
        <Table columns={[{ label: 'Day' }, { align: 'right', label: 'Invocations' }]}>
          {points.map((p) => (
            <Row key={p.day.toISOString()}>
              <Cell>{fmtDate(p.day)}</Cell>
              <Cell num>{p.count.toLocaleString()}</Cell>
            </Row>
          ))}
        </Table>
      </details>
    </Card>
  );
}
