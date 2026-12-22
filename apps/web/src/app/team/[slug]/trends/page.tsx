import { RangeProblem } from '@/components/RangeProblem';
import { ReportRangeControls } from '@/components/team-org/ReportRangeControls';
import { ScopedTrendCharts } from '@/components/team-org/ScopedTrendCharts';
import { EmptyState, PageHeader } from '@/components/ui';
import { teamTitle } from '@/lib/page-title';
import { parseReportRange } from '@/lib/reporting-range';
import { requireTeamLead } from '@/lib/roles';
import { pageParams, textParam } from '@/lib/route-params';
import { getTeamCostDuration } from '@/lib/scatter-queries';
import { held } from '@/lib/small-groups';
import { teamHref } from '@/lib/team-path';
import { resolveTeamVisibility } from '@/lib/team-queries';
import {
  getTeamActivityHeatmap,
  getTeamConcurrency,
  getTeamTrends,
  listTrendRepos,
} from '@/lib/trend-queries';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Trends');
}

export const dynamic = 'force-dynamic';
export default async function TeamTrendsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<
    Record<'from' | 'range' | 'repo' | 'to' | 'tz', string | string[] | undefined>
  >;
}) {
  const { slug } = await pageParams(params);
  const search = await searchParams;
  const window = parseReportRange(search);
  // A custom window is not a preset, so no chip may claim to be selected.
  const range = window.custom
    ? null
    : (([7, 30, 90].includes(window.days) ? window.days : 30) as 7 | 30 | 90);
  const { teamId, teamName } = await requireTeamLead(slug);
  const { totalCount, visibleIds } = await resolveTeamVisibility(teamId);
  const since = window.start;
  const repo = textParam(search.repo) || undefined;
  const [points, scatter, concurrency, heatmap, repos] = await Promise.all([
    getTeamTrends(visibleIds, since, { repo, until: window.end }),
    getTeamCostDuration(visibleIds, since, { repo, until: window.end }),
    getTeamConcurrency(visibleIds, since, { repo, until: window.end }),
    getTeamActivityHeatmap(visibleIds, since, window.end, window.timezone, repo),
    listTrendRepos(visibleIds),
  ]);
  return (
    <div className="space-y-6">
      <PageHeader
        action={
          <ReportRangeControls
            basePath={teamHref(slug, 'trends')}
            range={range}
            from={window.custom ? window.from : undefined}
            to={window.custom ? window.to : undefined}
            timezone={window.timezone}
            repo={repo}
            repos={repos}
          />
        }
        breadcrumb={teamName}
        description={`Sessions, cost and models per day · ${window.label} · ${visibleIds.length} of ${totalCount} members (those who share)`}
        title="Trends"
      />
      <RangeProblem problem={window.problem} shown={`the ${window.label}`} />
      {points.length === 0 ? (
        <EmptyState title="No activity in this period">
          No member who shares activity with the team ran a session in this period. Try a longer
          one.
        </EmptyState>
      ) : (
        <ScopedTrendCharts
          aggregateScatter
          concurrency={held(concurrency)}
          heatmap={held(heatmap)}
          period={window}
          points={held(points)}
          scatter={scatter}
          timezone={window.timezone}
        />
      )}
    </div>
  );
}
