import { HiddenNote } from '@/components/team-org/HiddenGroups';
import { ReportRangeControls } from '@/components/team-org/ReportRangeControls';
import { ScopedTrendCharts } from '@/components/team-org/ScopedTrendCharts';
import { EmptyState, PageHeader } from '@/components/ui';
import { orgViewIsHidden } from '@/lib/org-queries';
import { parseReportRange } from '@/lib/reporting-range';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { getOrgCostDuration } from '@/lib/scatter-queries';
import { VIEW_HIDDEN } from '@/lib/small-groups';
import {
  getOrgActivityHeatmap,
  getOrgConcurrency,
  getOrgTrends,
  listTrendRepos,
} from '@/lib/trend-queries';

export const dynamic = 'force-dynamic';
export default async function OrgTrendsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string; from?: string; to?: string; tz?: string; repo?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();
  const params = await searchParams;
  const window = parseReportRange(params);
  // A custom from/to window is not a preset. This used to coerce anything that
  // was not 7/30/90 down to 30, so a 45-day window was labelled "trailing 30
  // days" while the charts drew 45 and the 30d chip claimed to be selected.
  const custom = Boolean(params.from || params.to);
  const range = custom
    ? null
    : (([7, 30, 90].includes(window.days) ? window.days : 30) as 7 | 30 | 90);
  const since = window.start;
  const canView = canViewIndividuals(orgRole);
  const [isHidden, points, scatter, concurrency, heatmap, repos] = await Promise.all([
    orgViewIsHidden(since, canView, { repo: params.repo, until: window.end }),
    getOrgTrends(since, canView, { repo: params.repo, until: window.end }),
    getOrgCostDuration(since, canView, { repo: params.repo, until: window.end }),
    getOrgConcurrency(since, canView, { repo: params.repo, until: window.end }),
    getOrgActivityHeatmap(since, canView, window.end, window.timezone, params.repo),
    listTrendRepos(),
  ]);
  return (
    <div className="space-y-6">
      <PageHeader
        action={
          <ReportRangeControls
            basePath="/org/trends"
            range={range}
            from={params.from}
            to={params.to}
            timezone={window.timezone}
            repo={params.repo}
            repos={repos}
          />
        }
        breadcrumb="Org"
        description={`Daily activity and model mix · ${
          custom ? `${window.from} → ${window.to} (${window.days} days)` : `trailing ${range} days`
        }`}
        title="Trends"
      />
      {!isHidden && (
        <>
          <HiddenNote noun="day" rows={points} />
          <HiddenNote noun="hour of the week" rows={heatmap} />
        </>
      )}
      {isHidden ? (
        <EmptyState>{VIEW_HIDDEN}</EmptyState>
      ) : points.length === 0 ? (
        points.hidden ? null : (
          <EmptyState title="No activity in this period">
            Shared team sessions will appear here once agents report activity.
          </EmptyState>
        )
      ) : (
        <ScopedTrendCharts
          aggregateScatter
          concurrency={concurrency}
          heatmap={heatmap}
          period={window}
          points={points}
          scatter={scatter}
          timezone={window.timezone}
        />
      )}
    </div>
  );
}
