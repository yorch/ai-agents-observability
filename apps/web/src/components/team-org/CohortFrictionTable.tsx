import { Card, CardEmpty, Cell, Row, Table, TONE_BG, TONE_TEXT } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import type { CohortFrictionRow } from '@/lib/cohort-queries';
import { frictionBadge } from '@/lib/effectiveness';
import { fmtFriction } from '@/lib/fmt';

// Org cohort friction divergence — median friction per first-seen-month
// cohort, so a lead can see whether newer cohorts ramp to the same
// effectiveness as veterans. Server component (pure render); the query is
// already visibility-scoped to org-metadata sharers and leaves out small cohorts.
export function CohortFrictionTable({ rows }: { rows: CohortFrictionRow[] }) {
  return (
    <Card title="Friction by start month" contentClassName="space-y-3">
      <p className="text-xs text-text-2">
        Median friction of the developers who started in the same month. If newer groups stay higher
        than older ones, onboarding may need help. A group needs at least 3 developers.
      </p>

      {rows.length === 0 ? (
        <CardEmpty>No month has enough developers to compare.</CardEmpty>
      ) : (
        <Table
          columns={[
            { label: 'Started in' },
            { align: 'right', label: 'Developers' },
            { align: 'right', label: 'Median friction' },
            { label: 'Scale 0–1' },
          ]}
        >
          {rows.map((r) => {
            const median = r.medianFriction;
            const badge = frictionBadge(median);
            return (
              <Row key={r.cohortMonth}>
                <Cell className="text-xs">{r.cohortMonth}</Cell>
                <Cell num className="text-text-2">
                  {r.userCount}
                </Cell>
                <Cell num className={cx('py-2 text-right font-mono', TONE_TEXT[badge.tone])}>
                  {fmtFriction(median)}
                </Cell>
                <Cell className="w-32">
                  {/* Fixed 0-1 domain, not max-in-table: 0.47 vs 0.54 must not read as 87% vs 100%. */}
                  <div className="h-1.5 w-full rounded-full bg-surface-2">
                    <div
                      className={cx('h-full rounded-full', TONE_BG[badge.tone])}
                      style={{ width: `${Math.min(Math.max(median, 0), 1) * 100}%` }}
                    />
                  </div>
                </Cell>
              </Row>
            );
          })}
        </Table>
      )}
    </Card>
  );
}
