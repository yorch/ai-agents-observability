import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { TeamPrRollupTable } from '@/components/team-org/TeamPrRollupTable';
import { Stat } from '@/components/ui';
import { fmtHoursShort, fmtUsd } from '@/lib/fmt';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import {
  getTeamPRDeliveryStats,
  getTeamPrRollups,
  resolveTeamVisibility,
} from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Pull requests');
}

export const dynamic = 'force-dynamic';

export default async function TeamPrsPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { slug } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  const { teamId, teamName } = await requireTeamLead(slug);
  const since = daysAgo(range);

  const { totalCount, visibleIds } = await resolveTeamVisibility(teamId);
  const [prs, delivery] = await Promise.all([
    getTeamPrRollups(since, visibleIds),
    getTeamPRDeliveryStats(visibleIds, since),
  ]);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="Pull requests with agent work by the team"
        population={teamPopulation(visibleIds.length, totalCount)}
        range={range}
        title="Pull requests"
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="PRs opened" value={delivery.totalPRs.toString()} />
        <Stat label="Merge rate" value={`${Math.round(delivery.mergeRate * 100)}%`} />
        <Stat label="Median time to merge" value={fmtHoursShort(delivery.medianTimeToMergeHours)} />
        <Stat
          label="Avg cost / PR"
          value={delivery.avgCostPerPR > 0 ? fmtUsd(delivery.avgCostPerPR) : '—'}
        />
      </div>

      <TeamPrRollupTable rows={prs} />
    </div>
  );
}
