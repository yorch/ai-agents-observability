import { ReportDigest } from '@/components/reports/ReportDigest';
import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { TeamOverlapNote } from '@/components/team-org/TeamOverlapNote';
import { teamTitle } from '@/lib/page-title';
import { getTeamReport } from '@/lib/reporting-queries';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { getTeamCostDuration } from '@/lib/scatter-queries';
import { held } from '@/lib/small-groups';
import { teamApiHref, teamHref } from '@/lib/team-path';
import { resolveTeamVisibility } from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';
import { getTeamActivityHeatmap, getTeamConcurrency, getTeamTrends } from '@/lib/trend-queries';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Report');
}

export const dynamic = 'force-dynamic';

// One trailing window, read by the digest, the charts and the download alike.
// See the note on /org/report for why an arbitrary from/to has no meaning for a
// period-over-period digest, and why those belong on the trends pages instead.
export default async function TeamReportPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const [{ slug }, { range: rangeParam }] = await Promise.all([pageParams(params), searchParams]);
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  const { teamId, teamName } = await requireTeamLead(slug);
  const visibility = await resolveTeamVisibility(teamId);

  const since = daysAgo(range);
  const until = new Date();
  const options = { timezone: 'UTC', until };

  const [report, trends, scatter, concurrency, heatmap] = await Promise.all([
    getTeamReport({
      days: range,
      teamLabel: teamName,
      visibleIds: visibility.visibleIds,
    }),
    getTeamTrends(visibility.visibleIds, since, options),
    getTeamCostDuration(visibility.visibleIds, since, options),
    getTeamConcurrency(visibility.visibleIds, since, options),
    getTeamActivityHeatmap(visibility.visibleIds, since, until, 'UTC', undefined),
  ]);
  report.analytics = {
    concurrency: concurrency.map((p) => ({ ...p, day: p.day.toISOString().slice(0, 10) })),
    heatmap,
    scatter,
    trends: trends.map((p) => ({
      costUsd: p.costUsd,
      day: p.day.toISOString().slice(0, 10),
      sessionCount: p.sessionCount,
    })),
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="A summary to share. Totals only, no names"
        population={teamPopulation(visibility.visibleIds.length, visibility.totalCount)}
        range={range}
        title="Report"
      />
      <TeamOverlapNote />
      <ReportDigest
        trendPeriod={{ end: until, start: since }}
        apiHref={`${teamApiHref(slug, 'report')}?range=${range}`}
        report={report}
        trends={held(trends)}
        scatter={scatter}
        concurrency={held(concurrency)}
        heatmap={held(heatmap)}
        drilldownHref={`${teamHref(slug, 'sessions')}?from=${since.toISOString()}&to=${until.toISOString()}`}
        aggregateScatter
      />
    </div>
  );
}
