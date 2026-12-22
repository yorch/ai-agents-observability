import { RangeProblem } from '@/components/RangeProblem';
import { ReportRangeControls } from '@/components/team-org/ReportRangeControls';
import { ScopedTrendCharts } from '@/components/team-org/ScopedTrendCharts';
import { EmptyState, PageHeader } from '@/components/ui';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { parseReportRange } from '@/lib/reporting-range';
import { textParam } from '@/lib/route-params';
import { getUserCostDuration } from '@/lib/scatter-queries';
import { held } from '@/lib/small-groups';
import {
  getUserActivityHeatmap,
  getUserConcurrency,
  getUserTrends,
  listTrendRepos,
} from '@/lib/trend-queries';

export const metadata = { title: 'Trends · My agents' };

export const dynamic = 'force-dynamic';
export default async function MeTrendsPage({
  searchParams,
}: {
  searchParams: Promise<
    Record<'from' | 'range' | 'repo' | 'to' | 'tz', string | string[] | undefined>
  >;
}) {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }
  const params = await searchParams;
  const window = parseReportRange(params);
  // A custom window is not a preset, so no chip may claim to be selected.
  const range = window.custom
    ? null
    : (([7, 30, 90].includes(window.days) ? window.days : 30) as 7 | 30 | 90);
  const since = window.start;
  const repo = textParam(params.repo) || undefined;
  const [points, scatter, concurrency, heatmap, repos] = await Promise.all([
    getUserTrends(user.id, since, { repo, until: window.end }),
    getUserCostDuration(user.id, since, { repo, until: window.end }),
    getUserConcurrency(user.id, since, { repo, until: window.end }),
    getUserActivityHeatmap(user.id, since, window.end, window.timezone, repo),
    listTrendRepos([user.id]),
  ]);
  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Me"
        title="My trends"
        description={`Sessions, cost and models per day · ${window.label} · your sessions`}
        action={
          <ReportRangeControls
            basePath="/me/trends"
            range={range}
            from={window.custom ? window.from : undefined}
            to={window.custom ? window.to : undefined}
            timezone={window.timezone}
            repo={repo}
            repos={repos}
          />
        }
      />
      <RangeProblem problem={window.problem} shown={`the ${window.label}`} />
      {points.length === 0 ? (
        <EmptyState title="No activity in this period">
          No session of yours started in this period. Try a longer one.
        </EmptyState>
      ) : (
        <ScopedTrendCharts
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
