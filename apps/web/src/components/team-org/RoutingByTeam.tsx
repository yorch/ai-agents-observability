import { Cell, EmptyState, Row, SectionHeader, Table } from '@/components/ui';
import { fmtPctOrDash, fmtUsdOrDash } from '@/lib/fmt';
import type { RoutingTeamRow } from '@/lib/org-queries';
import type { Held } from '@/lib/small-groups';
import { HeldRows } from './HiddenGroups';

// Presentational only — the page fetches getRoutingSpendByTeam and passes rows
// in. This is an accountability surface, not an enforcement one: the platform
// is observe-only (DESIGN_DOC §10.3a), so this table never blocks or reroutes
// a live call — it just tells leads who's burning premium-model spend on
// retrieval-only work so they can act. Pairs with the org-wide `routing_waste`
// alert, which fires on the aggregate total; this is the by-team breakdown.

// Flag a team's row when its retrieval spend is a high share of its total
// premium spend — same accent thresholds pattern as the page's other cards.
const HIGH_SHARE_THRESHOLD = 0.25;

export type RoutingByTeamProps = {
  rows: Held<RoutingTeamRow>;
};

export function RoutingByTeam({ rows }: RoutingByTeamProps) {
  return (
    <div className="space-y-3">
      <SectionHeader>Routing accountability by team</SectionHeader>
      <p className="text-xs text-text-2">
        Cost of turns that only read files or searched, on models with a cheaper alternative.
        Nothing is blocked. The <span className="font-mono text-text-2">routing_waste</span> alert
        can tell you when a team&rsquo;s share gets high.
      </p>

      <HeldRows
        empty={
          <EmptyState>
            No team ran read-only turns on a model with a cheaper alternative in this period.
          </EmptyState>
        }
        noun="team"
        rows={rows}
      >
        {(shown) => (
          <Table
            columns={[
              { label: 'Team' },
              { align: 'right', label: 'Read and search cost' },
              { align: 'right', label: 'Total on those models' },
              { align: 'right', label: 'Share' },
            ]}
          >
            {shown.map((r) => {
              // A share needs both halves measured. Where the denominator is
              // unattributed the cell shows a dash rather than a percentage of a
              // number that does not exist.
              const share =
                r.premiumTotalUsd !== null &&
                r.premiumTotalUsd > 0 &&
                r.premiumRetrievalUsd !== null
                  ? r.premiumRetrievalUsd / r.premiumTotalUsd
                  : null;
              const highShare = share !== null && share > HIGH_SHARE_THRESHOLD;
              return (
                <Row key={r.teamSlug}>
                  <Cell className="text-text">{r.teamName}</Cell>
                  <Cell num className="text-text">
                    {fmtUsdOrDash(r.premiumRetrievalUsd)}
                  </Cell>
                  <Cell num className="text-text-2">
                    {fmtUsdOrDash(r.premiumTotalUsd)}
                  </Cell>
                  <Cell
                    num
                    className={`px-4 py-3 text-right font-mono font-medium ${highShare ? 'text-warn' : 'text-text-2'}`}
                  >
                    {fmtPctOrDash(share)}
                  </Cell>
                </Row>
              );
            })}
          </Table>
        )}
      </HeldRows>
    </div>
  );
}
