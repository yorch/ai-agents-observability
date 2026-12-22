import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtUsd } from '@/lib/fmt';
import type { TeamModelGovernanceRow } from '@/lib/org-queries';
import type { Held } from '@/lib/small-groups';
import { HeldRows } from './HiddenGroups';

export function ModelGovernanceTable({ rows }: { rows: Held<TeamModelGovernanceRow> }) {
  return (
    <Card title="Model governance by team" contentClassName="space-y-3">
      <p className="text-xs text-text-3">Top model by cost per team (top 10 teams).</p>
      <HeldRows
        empty={<CardEmpty>No model usage in this period.</CardEmpty>}
        noun="team"
        rows={rows}
      >
        {(shown) => (
          <Table
            columns={[
              { label: 'Team' },
              { label: 'Top Model' },
              { align: 'right', label: 'Model Cost %' },
              { align: 'right', label: 'Total Cost' },
            ]}
          >
            {shown.map((row) => (
              <Row key={row.teamSlug}>
                <Cell className="text-text">{row.teamName}</Cell>
                <Cell className="whitespace-nowrap font-mono text-xs text-text-2">
                  {row.topModel}
                </Cell>
                <Cell num className="text-text-2 text-xs">
                  {row.modelCostPct.toFixed(0)}%
                </Cell>
                <Cell num className="text-xs text-text-2">
                  {fmtUsd(row.totalCostUsd)}
                </Cell>
              </Row>
            ))}
          </Table>
        )}
      </HeldRows>
    </Card>
  );
}
