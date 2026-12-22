import type { AuditPerson, OwnAuditEntry } from '@ai-agents-observability/queries/me-read-queries';
import Link from 'next/link';
import { ButtonLink, Card, Cell, EmptyState, Pagination, Row, Table } from '@/components/ui';
import { describeAudit } from '@/lib/audit-view';
import { fmtDateTime } from '@/lib/fmt';

type AuditTableProps = {
  currentPage: number;
  /** A filter is applied, so an empty table says nothing about who read the data. */
  filtered?: boolean;
  /** Builds the pager href for a page, preserving any active filters. */
  hrefFor?: (page: number) => string;
  people: ReadonlyMap<string, AuditPerson>;
  rows: OwnAuditEntry[];
  total: number;
  viewerId: string;
};

const PAGE_SIZE = 25;

export function AuditTable({
  rows,
  total,
  currentPage,
  filtered = false,
  people,
  viewerId,
  hrefFor = (page) => `?page=${page}`,
}: AuditTableProps) {
  if (rows.length === 0) {
    // "No one has accessed your data yet" is a reassuring claim, and on an
    // out-of-range page it is a false one — there are entries, just not here.
    if (total > 0) {
      return (
        <EmptyState
          title="Nothing on this page"
          action={
            <ButtonLink variant="secondary" href={hrefFor(1)}>
              Back to page 1
            </ButtonLink>
          }
        >
          These entries start on an earlier page.
        </EmptyState>
      );
    }
    return (
      <EmptyState>
        {filtered ? 'No entries match these filters.' : 'No one has accessed your data yet.'}
      </EmptyState>
    );
  }

  return (
    <div className="space-y-4">
      <Card>
        <Table
          columns={[
            { label: 'When (UTC)' },
            { label: 'Who' },
            { label: 'What' },
            { label: 'About' },
            { label: 'Details' },
          ]}
        >
          {rows.map((row) => {
            const view = describeAudit(row, viewerId, people);
            return (
              <Row key={row.id}>
                <Cell className="text-text-2 whitespace-nowrap">{fmtDateTime(row.ts)}</Cell>
                <Cell className="text-text">
                  {view.who}
                  {view.via && <p className="text-xs text-text-3">via {view.via}</p>}
                </Cell>
                <Cell className="text-text-2">{view.what}</Cell>
                <Cell className="text-text-2 text-xs">
                  {view.about.href ? (
                    <Link href={view.about.href} className="hover:text-text underline">
                      {view.about.text}
                    </Link>
                  ) : (
                    view.about.text
                  )}
                </Cell>
                <Cell className="text-text-2 text-xs">{view.details ?? '—'}</Cell>
              </Row>
            );
          })}
        </Table>
      </Card>

      <Pagination page={currentPage} pageSize={PAGE_SIZE} total={total} hrefFor={hrefFor} />
    </div>
  );
}
