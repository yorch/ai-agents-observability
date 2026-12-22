import { RangeProblem } from '@/components/RangeProblem';
import { HiddenNote } from '@/components/team-org/HiddenGroups';
import { ReportRangeControls } from '@/components/team-org/ReportRangeControls';
import { ScopedTrendCharts } from '@/components/team-org/ScopedTrendCharts';
import { EmptyState, PageHeader } from '@/components/ui';
import { orgViewIsHidden } from '@/lib/org-queries';
import { parseReportRange } from '@/lib/reporting-range';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { textParam } from '@/lib/route-params';
import { getOrgCostDuration } from '@/lib/scatter-queries';
import { shownRows, VIEW_HIDDEN } from '@/lib/small-groups';
import {
  getOrgActivityHeatmap,
  getOrgConcurrency,
  getOrgTrends,
  HOURS_WITHHELD,
  listTrendRepos,
  REPO_FILTER_WITHHELD,
} from '@/lib/trend-queries';

export const metadata = { title: 'Trends · Org' };

export const dynamic = 'force-dynamic';
export default async function OrgTrendsPage({
  searchParams,
}: {
  searchParams: Promise<
    Record<'from' | 'range' | 'repo' | 'to' | 'tz', string | string[] | undefined>
  >;
}) {
  const { orgRole } = await requireOrgViewer();
  const params = await searchParams;
  const window = parseReportRange(params);
  // A custom window is not a preset, so no chip may claim to be selected.
  const range = window.custom
    ? null
    : (([7, 30, 90].includes(window.days) ? window.days : 30) as 7 | 30 | 90);
  const since = window.start;
  const canView = canViewIndividuals(orgRole);
  const askedRepo = textParam(params.repo) || undefined;
  const repo = canView ? askedRepo : undefined;
  const [isHidden, points, scatter, concurrency, heatmap, repos] = await Promise.all([
    orgViewIsHidden(since, canView, window.end),
    getOrgTrends(since, canView, { repo, until: window.end }),
    // Any two periods can be compared, so only the set ones have this for a viewer of totals.
    canView || !window.custom
      ? getOrgCostDuration(since, canView, { repo, until: window.end })
      : undefined,
    getOrgConcurrency(since, canView, { repo, until: window.end }),
    getOrgActivityHeatmap(since, canView, window.end, window.timezone, repo),
    canView ? listTrendRepos() : [],
  ]);
  return (
    <div className="space-y-6">
      <PageHeader
        action={
          <ReportRangeControls
            basePath="/org/trends"
            range={range}
            from={window.custom ? window.from : undefined}
            to={window.custom ? window.to : undefined}
            timezone={window.timezone}
            repo={repo}
            repos={repos}
            totalsOnly={!canView}
          />
        }
        breadcrumb="Org"
        description={`${canView ? 'Sessions, cost and models' : 'Sessions and cost'} per day · ${window.label} · developers who share activity with the org`}
        title="Trends"
      />
      <RangeProblem problem={window.problem} shown={`the ${window.label}`} />
      {askedRepo && !canView && (
        <p className="text-sm text-text-2" role="status">
          {REPO_FILTER_WITHHELD} Showing all repos.
        </p>
      )}
      {!isHidden && (
        <>
          <HiddenNote noun="day" rows={points} />
          {!canView && (
            <p className="text-xs text-text-3">
              {HOURS_WITHHELD}
              {window.custom && ' Cost against duration is shown for the last 7, 30 or 90 days.'}
            </p>
          )}
        </>
      )}
      {isHidden ? (
        <EmptyState>{VIEW_HIDDEN}</EmptyState>
      ) : shownRows(points).length === 0 ? (
        points.hidden ? null : (
          <EmptyState title="No activity in this period">
            No developer who shares activity with the org ran a session in this period. Try a longer
            one.
          </EmptyState>
        )
      ) : (
        <ScopedTrendCharts
          aggregateScatter
          concurrency={concurrency}
          heatmap={heatmap}
          period={window}
          points={points}
          {...(scatter && { scatter })}
          timezone={window.timezone}
        />
      )}
    </div>
  );
}
