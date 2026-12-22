import { HeldRows } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { BarChart, Card, CardEmpty, Cell, Row, Stat, Table } from '@/components/ui';
import { fmtDayShort, fmtHoursShort, fmtUsd } from '@/lib/fmt';
import {
  getOrgCheckHealth,
  getOrgPRDeliveryStats,
  getOrgReviewHealth,
  getPRWeeklyTrend,
  getTopReposByPR,
} from '@/lib/org-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { MIN_GROUP_USERS, PR_COST_NOTE } from '@/lib/small-groups';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Delivery · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgDeliveryPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const canView = canViewIndividuals(orgRole);

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 90) as 7 | 30 | 90;
  const since = daysAgo(range);
  const trendWeeks = range === 7 ? 4 : range === 30 ? 12 : 26;

  const [stats, weeklyTrend, topRepos, reviews, checkHealth] = await Promise.all([
    getOrgPRDeliveryStats(since),
    getPRWeeklyTrend(trendWeeks, canView),
    getTopReposByPR(since, canView),
    getOrgReviewHealth(since),
    getOrgCheckHealth(since),
  ]);

  const anyWeekHidden = weeklyTrend.some((w) => w.totalCostUsd === null);
  const weekCost = (usd: number | null) => (usd === null ? 'Hidden' : fmtUsd(usd));

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="Pull requests: how many, how fast, and what agent work on them cost"
        population="all pull requests in the connected repos"
        range={range}
        title="Delivery"
      />

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat
          label="PRs opened"
          value={stats.totalPRs.toString()}
          sub={`${stats.mergedPRs} merged`}
        />
        <Stat
          label="Merge rate"
          value={`${(stats.mergeRate * 100).toFixed(0)}%`}
          {...(stats.totalPRs > 0 ? { sub: `${stats.totalPRs - stats.mergedPRs} unmerged` } : {})}
        />
        <Stat
          label="Median time to merge"
          value={fmtHoursShort(stats.medianTimeToMergeHours)}
          sub="from open to merge"
        />
        <Stat
          label="Avg cost / PR"
          value={stats.avgCostPerPR > 0 ? fmtUsd(stats.avgCostPerPR) : '—'}
          {...(stats.medianCostPerPR != null
            ? { sub: `median ${fmtUsd(stats.medianCostPerPR)}` }
            : {})}
        />
      </div>

      {/* Revert signal */}
      {stats.mergedPRs > 0 && (
        <div
          className={`rounded-lg border px-4 py-3 text-sm ${
            stats.revertRate > 0.05
              ? 'border-warn-line bg-warn-soft text-warn'
              : 'border-border bg-surface text-text-2'
          }`}
        >
          <span className="font-semibold">Revert rate:</span> {(stats.revertRate * 100).toFixed(1)}%
          ({stats.revertedPRs} of {stats.mergedPRs} merged PRs reverted)
          {stats.revertRate > 0.05 && ' — above 5% threshold, worth investigating.'}
        </div>
      )}

      {/* Weekly PR trend */}
      {weeklyTrend.length > 0 && (
        <Card>
          <h2 className="mb-4 font-display text-sm font-semibold text-text">
            Weekly merged PRs ({trendWeeks} weeks)
          </h2>
          <BarChart
            data={weeklyTrend.map((w) => ({
              label: fmtDayShort(new Date(w.week)),
              tip: `${w.mergedPRs.toLocaleString()} ${w.mergedPRs === 1 ? 'PR' : 'PRs'} · ${w.totalCostUsd === null ? 'cost hidden' : fmtUsd(w.totalCostUsd)}`,
              values: [w.mergedPRs],
            }))}
            format={(v) => v.toLocaleString()}
            integer
            series={['Merged PRs']}
            xTitle="Week starting (UTC)"
            yTitle="Merged PRs"
          />
          <details className="mt-4 text-sm text-text-2">
            <summary className="cursor-pointer text-text-3">View chart data</summary>
            <Table
              columns={[
                { label: 'Week' },
                { align: 'right', label: 'Merged PRs' },
                { align: 'right', label: 'Total cost' },
              ]}
            >
              {weeklyTrend.map((w) => (
                <Row key={w.week.toISOString()}>
                  <Cell>{fmtDayShort(new Date(w.week))}</Cell>
                  <Cell num>{w.mergedPRs.toLocaleString()}</Cell>
                  <Cell num>{weekCost(w.totalCostUsd)}</Cell>
                </Row>
              ))}
            </Table>
          </details>
          {anyWeekHidden && (
            <p className="mt-3 text-xs text-text-3">
              A week without a cost is hidden to protect individuals: fewer than {MIN_GROUP_USERS}{' '}
              developers worked on its pull requests, or it would give such a week away.
            </p>
          )}
        </Card>
      )}

      {/* Review health */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Review health</h2>
        {reviews.reviewedPrs === 0 ? (
          <CardEmpty>
            No submitted reviews recorded in this period. Review data arrives via the
            pull_request_review webhook.
          </CardEmpty>
        ) : (
          <div className="grid gap-4 sm:grid-cols-3">
            <Stat
              label="Median time to first review"
              value={fmtHoursShort(reviews.medianHoursToFirstReview)}
              sub="from PR open to first submitted review"
            />
            <Stat
              label="Reviews / PR"
              value={reviews.avgReviewsPerPr.toFixed(1)}
              sub={`${reviews.totalReviews} reviews on ${reviews.reviewedPrs} PRs`}
            />
            <Stat
              label="Reviewed PRs"
              value={String(reviews.reviewedPrs)}
              sub="PRs with at least one submitted review"
            />
          </div>
        )}
      </Card>

      {/* CI check health */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Failing CI checks</h2>
        {checkHealth.length === 0 ? (
          <CardEmpty>
            No failing check runs recorded in this period. Per-run outcomes arrive via the check_run
            webhook.
          </CardEmpty>
        ) : (
          <Table
            columns={[
              { label: 'Check' },
              { align: 'right', label: 'Runs' },
              { align: 'right', label: 'Failures' },
              { align: 'right', label: 'Failure rate' },
            ]}
          >
            {checkHealth.map((c) => (
              <Row key={c.checkName}>
                <Cell className="text-xs text-text">{c.checkName}</Cell>
                <Cell num className="text-text-2">
                  {c.totalRuns}
                </Cell>
                <Cell num className="text-text-2">
                  {c.failures}
                </Cell>
                <Cell
                  num
                  className={`py-2 text-right font-mono ${
                    c.failureRate > 0.3 ? 'text-warn' : 'text-text-2'
                  }`}
                >
                  {(c.failureRate * 100).toFixed(0)}%
                </Cell>
              </Row>
            ))}
          </Table>
        )}
        <p className="text-xs text-text-3">
          Checks that fail often on agent-linked PRs are either guarding real quality issues or
          flaky — both worth investigating.
        </p>
      </Card>

      {/* Top repos by PR activity */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">Top repos by merged PRs</h2>
        <HeldRows
          empty={<CardEmpty>No merged PRs in this period.</CardEmpty>}
          noun="repo"
          rows={topRepos}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Repo' },
                { align: 'right', label: 'Merged PRs' },
                { align: 'right', label: 'Median time to merge' },
                { align: 'right', label: 'Avg cost / PR' },
              ]}
            >
              {shown.map((r) => (
                <Row key={`${r.repoOwner}/${r.repoName}`}>
                  <Cell className="text-xs text-text">
                    {r.repoOwner}/{r.repoName}
                  </Cell>
                  <Cell num className="text-text-2">
                    {r.mergedPRs}
                  </Cell>
                  <Cell num className="text-text-2">
                    {fmtHoursShort(r.medianTimeToMergeHours)}
                  </Cell>
                  <Cell num>{r.avgCostUsd > 0 ? fmtUsd(r.avgCostUsd) : '—'}</Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </Card>

      <p className="text-xs text-text-3 text-center pt-2">{PR_COST_NOTE}</p>
    </div>
  );
}
