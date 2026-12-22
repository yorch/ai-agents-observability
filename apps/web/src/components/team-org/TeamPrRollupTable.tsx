import { Card, CardEmpty, Cell, Row, Table } from '@/components/ui';
import { fmtDate, fmtHoursShort, fmtUsd } from '@/lib/fmt';
import { PR_COST_NOTE } from '@/lib/small-groups';
import type { TeamPrRollupRow } from '@/lib/team-queries';

export function TeamPrRollupTable({ rows }: { rows: TeamPrRollupRow[] }) {
  if (rows.length === 0) {
    return (
      <Card title="Merged PRs" contentClassName="space-y-3">
        <CardEmpty>No merged PRs in this period.</CardEmpty>
      </Card>
    );
  }

  return (
    <Card title="Merged PRs" contentClassName="space-y-3">
      <Table
        columns={[
          { label: 'PR' },
          { label: 'Title' },
          { label: 'Author' },
          { label: 'Merged' },
          { label: 'Cost' },
          { align: 'right', label: 'Sessions you can see' },
          { align: 'right', label: 'Time to merge' },
        ]}
      >
        {rows.map((row) => (
          <Row key={`${row.repoOwner}/${row.repoName}/${row.prNumber}`}>
            <Cell>
              <a
                href={`https://github.com/${row.repoOwner}/${row.repoName}/pull/${row.prNumber}`}
                target="_blank"
                rel="noopener noreferrer"
                className="text-accent hover:underline font-mono text-xs"
              >
                #{row.prNumber}
              </a>
            </Cell>
            <Cell className="text-text-2 truncate max-w-xs">{row.title || '(untitled)'}</Cell>
            <Cell className="text-text-2 text-xs">{row.authorGithubLogin}</Cell>
            <Cell className="text-text-2 text-xs">{fmtDate(row.mergedAt)}</Cell>
            <Cell>
              <div className="inline-flex rounded-full bg-surface-2 px-2 py-0.5 font-mono text-xs text-text-2">
                {fmtUsd(row.totalCostUsd)}
              </div>
            </Cell>
            <Cell num className="text-text-2 text-xs">
              {row.sessionCount}
            </Cell>
            <Cell num className="text-text-2 text-xs">
              {row.timeToMergeHours !== null ? fmtHoursShort(row.timeToMergeHours) : '—'}
            </Cell>
          </Row>
        ))}
      </Table>
      <p className="text-xs text-text-3">{PR_COST_NOTE}</p>
    </Card>
  );
}
