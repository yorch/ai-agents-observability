import { RangeProblem } from '@/components/RangeProblem';
import { ReportRangeControls } from '@/components/team-org/ReportRangeControls';
import { ScopedTrendCharts } from '@/components/team-org/ScopedTrendCharts';
import { EmptyState, PageHeader } from '@/components/ui';
import { parseReportRange } from '@/lib/reporting-range';
import { requireOrgViewer } from '@/lib/roles';
import { textParam } from '@/lib/route-params';
import { getOrgCostDuration } from '@/lib/scatter-queries';
import {
  getOrgActivityHeatmap,
  getOrgConcurrency,
  getOrgTrends,
  listTrendRepos,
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
  await requireOrgViewer();
  const params = await searchParams;
  const window = parseReportRange(params);
  // A custom window is not a preset, so no chip may claim to be selected.
  const range = window.custom
    ? null
    : (([7, 30, 90].includes(window.days) ? window.days : 30) as 7 | 30 | 90);
  const since = window.start;
  const repo = textParam(params.repo) || undefined;
  const [points, scatter, concurrency, heatmap, repos] = await Promise.all([
    getOrgTrends(since, { repo, until: window.end }),
    getOrgCostDuration(since, { repo, until: window.end }),
    getOrgConcurrency(since, { repo, until: window.end }),
    getOrgActivityHeatmap(since, window.end, window.timezone, repo),
    listTrendRepos(),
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
          />
        }
        breadcrumb="Org"
        description={`Sessions, cost and models per day · ${window.label} · developers who share activity with the org`}
        title="Trends"
      />
      <RangeProblem problem={window.problem} shown={`the ${window.label}`} />
      {points.length === 0 ? (
        <EmptyState title="No activity in this period">
          No developer who shares activity with the org ran a session in this period. Try a longer
          one.
        </EmptyState>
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
