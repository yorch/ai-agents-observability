import { CostAttributionNote } from '@/components/CostAttributionNote';
import { FrictionDistributionChart } from '@/components/me/FrictionDistributionChart';
import { ModelMixChart } from '@/components/me/ModelMix';
import { OversightPanel } from '@/components/me/OversightPanel';
import { ShapeDistributionChart } from '@/components/me/ShapeDistributionChart';
import { TopTools } from '@/components/me/TopTools';
import { CohortFrictionTrendChart } from '@/components/team-org/CohortFrictionTrendChart';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, EmptyState, Stat } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import {
  getTeamEffectivenessDistribution,
  getTeamFrictionTrend,
} from '@/lib/effectiveness-queries';
import { fmtUsd } from '@/lib/fmt';
import { getModelPolicies } from '@/lib/model-policy';
import { getTeamOversight } from '@/lib/oversight-queries';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { computeRoutingRecommendations } from '@/lib/routing-queries';
import {
  getTeamModelMix,
  getTeamRoutingBreakdown,
  getTeamSummaryWithDelta,
  getTeamTopTools,
  resolveTeamVisibility,
} from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Overview');
}

export const dynamic = 'force-dynamic';

export default async function TeamOverviewPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { slug } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const since = daysAgo(range);

  const { teamId, teamName } = await requireTeamLead(slug);

  const { totalCount, visibleIds } = await resolveTeamVisibility(teamId);

  const [
    { current: summary, deltas },
    tools,
    models,
    routing,
    effectiveness,
    frictionTrend,
    oversight,
    coverage,
  ] = await Promise.all([
    getTeamSummaryWithDelta(range, visibleIds),
    getTeamTopTools(since, visibleIds),
    getTeamModelMix(since, visibleIds),
    getTeamRoutingBreakdown(since, visibleIds),
    getTeamEffectivenessDistribution(visibleIds, { since }),
    getTeamFrictionTrend(visibleIds, { since }),
    getTeamOversight(visibleIds, since),
    // The routing card's dollars are the P14-005 redistribution, which exists
    // only for events that carry turn linkage — so the card states its coverage
    // rather than letting a short list read as efficient routing.
    getAttributionCoverage(visibleIds, since),
  ]);

  const policies = await getModelPolicies(routing.map((r) => r.agentType));
  const {
    estimatedMonthlySavingHigh,
    estimatedMonthlySavingLow,
    recommendations: routingRecs,
  } = computeRoutingRecommendations(routing, range, policies);

  const hasData = summary.sessionCount > 0;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description={`Trailing ${range} days`}
        range={range}
        title="Overview"
      />

      {/* Summary cards */}
      <div
        className={cx(
          'grid grid-cols-2 gap-4 md:grid-cols-5',
          // Five tiles in two columns leave an orphan; the last spans the row on mobile.
          '[&>:last-child]:col-span-2 md:[&>:last-child]:col-span-1',
        )}
      >
        <Stat
          label="Sessions"
          value={summary.sessionCount.toString()}
          delta={deltas.sessionCount}
        />
        <Stat
          label="Cost"
          value={fmtUsd(summary.totalCostUsd)}
          delta={deltas.totalCostUsd}
          deltaInverted
        />
        <Stat label="Hours" value={summary.totalHours.toFixed(1)} delta={deltas.totalHours} />
        <Stat
          label="Active members"
          value={summary.activeMembers.toString()}
          sub={`of ${totalCount} on roster`}
          delta={deltas.activeMembers}
        />
        <Stat
          label="Cache hit rate"
          value={`${summary.cacheHitRate.toFixed(1)}%`}
          delta={deltas.cacheHitRate}
        />
      </div>

      {!hasData ? (
        <EmptyState title="No activity yet">
          Sessions will appear here once team members install the hook and run an agent.
        </EmptyState>
      ) : (
        <>
          <OversightPanel data={oversight} scope="team" />
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <Card title="Team routing opportunities" caption={`Trailing ${range} days`}>
              {routingRecs.length === 0 ? (
                <div className="space-y-3">
                  <CardEmpty>No high-confidence routing opportunities in this period.</CardEmpty>
                  <CostAttributionNote coverage={coverage} />
                </div>
              ) : (
                <div className="space-y-2">
                  <p className="text-xs text-text-2">
                    Estimated{' '}
                    <span className="font-mono text-good">
                      {fmtUsd(estimatedMonthlySavingLow)}–{fmtUsd(estimatedMonthlySavingHigh)} / mo
                    </span>{' '}
                    by routing retrieval-heavy turns to a cheaper model.
                  </p>
                  {routingRecs.slice(0, 3).map((r) => (
                    <div
                      key={`${r.agentType}:${r.model}`}
                      className="rounded border border-border bg-surface-2 px-3 py-2"
                    >
                      <p className="text-sm text-text">
                        <span className="font-mono">{r.model}</span> ·{' '}
                        {fmtUsd(r.cheapCategorySpend)} retrieval spend
                      </p>
                      <p className="text-xs text-text-3">
                        {r.cheapCategoryCalls.toLocaleString()} calls · confidence {r.confidence}
                      </p>
                    </div>
                  ))}
                  <CostAttributionNote coverage={coverage} />
                </div>
              )}
            </Card>
            <Card
              title="Team cache efficiency guidance"
              caption={`Current hit rate: ${summary.cacheHitRate.toFixed(1)}%`}
            >
              {summary.cacheHitRate < 20 ? (
                <p className="text-sm text-text-2">
                  Cache reuse is low for this team. Encourage longer-running sessions and stable
                  prompt/context scaffolds to reduce repeated full-price input tokens.
                </p>
              ) : summary.cacheHitRate < 40 ? (
                <p className="text-sm text-text-2">
                  Cache reuse is moderate. A small push toward fewer restarts and consistent context
                  can move this into the 40–60% efficient range.
                </p>
              ) : (
                <p className="text-sm text-text-2">
                  Cache reuse is in the healthy range. Keep current session continuity habits to
                  sustain savings.
                </p>
              )}
            </Card>
          </div>
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <TopTools title="Top tools" tools={tools} />
            <ModelMixChart models={models} />
          </div>
          <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
            <FrictionDistributionChart distribution={effectiveness} />
            <ShapeDistributionChart histogram={effectiveness.shapeMix} />
          </div>
          <CohortFrictionTrendChart points={frictionTrend} title="Team friction trend (weekly)" />
        </>
      )}
    </div>
  );
}
