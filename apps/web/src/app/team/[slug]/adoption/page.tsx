import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { Card, SectionHeader, Stat } from '@/components/ui';
import { fmtPct } from '@/lib/fmt';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { getTeamSessionFrequencyDistribution, resolveTeamVisibility } from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Adoption');
}

export const dynamic = 'force-dynamic';

export default async function TeamAdoptionPage({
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

  const { visibleIds, totalCount } = await resolveTeamVisibility(teamId);
  const distribution = await getTeamSessionFrequencyDistribution(visibleIds, since);

  const activeCount = distribution
    .filter((b) => b.bucket !== 'Inactive')
    .reduce((s, b) => s + b.userCount, 0);
  const adoptionRate = visibleIds.length > 0 ? activeCount / visibleIds.length : 0;
  const notShared = totalCount - visibleIds.length;
  const maxCount = Math.max(...distribution.map((b) => b.userCount), 1);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="Who on the team uses AI coding agents, and how often"
        population={teamPopulation(visibleIds.length, totalCount)}
        range={range}
        title="Adoption"
      />

      <div className="grid gap-4 sm:grid-cols-3">
        <Stat
          label="Members"
          value={totalCount.toString()}
          sub={notShared > 0 ? `${notShared} not shared` : 'on the team'}
        />
        <Stat
          label="Active members"
          value={activeCount.toString()}
          sub="with at least one session they share"
        />
        <Stat
          label="Adoption rate"
          value={visibleIds.length > 0 ? `${Math.round(adoptionRate * 100)}%` : '—'}
          sub="of members who share"
        />
      </div>

      <Card>
        <SectionHeader>Session frequency</SectionHeader>
        <div className="space-y-3">
          {distribution.map((b) => (
            <div key={b.bucket}>
              <div className="mb-1 flex items-center justify-between">
                <span className="text-sm text-text">{b.bucket}</span>
                <span className="font-mono text-sm text-text-2">
                  {b.userCount} member{b.userCount !== 1 ? 's' : ''}
                  {visibleIds.length > 0 && ` · ${fmtPct(b.userCount / visibleIds.length)}`}
                </span>
              </div>
              <div className="h-2 rounded-full bg-surface-2">
                <div
                  className="h-2 rounded-full bg-accent transition-all"
                  style={{ width: `${(b.userCount / maxCount) * 100}%` }}
                />
              </div>
            </div>
          ))}
        </div>
        <p className="mt-4 text-xs text-text-3">
          Sessions per member in the period: Inactive 0, Light 1–4, Moderate 5–19, Active 20–49,
          Power 50 or more. Only the {visibleIds.length} of {totalCount} members who share are
          counted.
        </p>
      </Card>
    </div>
  );
}
