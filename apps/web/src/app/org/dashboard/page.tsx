import { FrictionDistributionChart } from '@/components/me/FrictionDistributionChart';
import { ShapeDistributionChart } from '@/components/me/ShapeDistributionChart';
import { TopTools } from '@/components/me/TopTools';
import { AdoptionFunnel } from '@/components/team-org/AdoptionFunnel';
import { CohortFrictionTable } from '@/components/team-org/CohortFrictionTable';
import { CohortFrictionTrendChart } from '@/components/team-org/CohortFrictionTrendChart';
import { DateRangePicker } from '@/components/team-org/DateRangePicker';
import { HeldRows, HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { ModelGovernanceTable } from '@/components/team-org/ModelGovernanceTable';
import { ORG_POPULATION } from '@/components/team-org/PageHeader';
import { ProjectionRealization } from '@/components/team-org/ProjectionRealization';
import { SpendForecast } from '@/components/team-org/SpendForecast';
import {
  axisMoney,
  BarChart,
  Card,
  CardEmpty,
  Cell,
  PageHeader,
  Row,
  Stat,
  Table,
} from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { getOrgCohortFriction } from '@/lib/cohort-queries';
import { fmtDayShort, fmtUsd } from '@/lib/fmt';
import { claimIsShown, outcomeIsShown, registerSpendClaims } from '@/lib/org-claims';
import {
  getActiveBudget,
  getAnomalies,
  getCostByModel,
  getCostByRepo,
  getCostByTeam,
  getOrgAdoptionFunnel,
  getOrgEffectiveness,
  getOrgFrictionTrend,
  getOrgSummaryWithDelta,
  getOrgTopTools,
  getSpendForecast,
  getTeamModelGovernance,
  getTeamSpendForecast,
  getWeeklyCostTrend,
  orgViewIsHidden,
  type TeamModelGovernanceRow,
} from '@/lib/org-queries';
import { getGuardMetrics, getSpendActuals } from '@/lib/projection-queries';
import {
  listClosedProjections,
  type RegisteredProjection,
  realizeProjection,
} from '@/lib/projections';
import { canViewIndividuals, isOrgAdmin, requireOrgViewer } from '@/lib/roles';
import { held, hiddenBecause, shownRows } from '@/lib/small-groups';
import { teamHref } from '@/lib/team-path';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Dashboard · Org' };
export const dynamic = 'force-dynamic';

export default async function OrgDashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const since = daysAgo(range);

  const { orgRole } = await requireOrgViewer();
  const isAdmin = isOrgAdmin(orgRole);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="Dashboard" />;
  }

  // Calendar boundaries for the spend forecast: month-to-date pace and the
  // trailing-7d run rate. Kept out of the query so the "days elapsed" math is
  // visible and testable here rather than buried in SQL.
  const now = new Date();
  const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const last7Start = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

  const [
    summaryWithDelta,
    teamCost,
    repoCost,
    modelCost,
    tools,
    trend,
    anomalies,
    effectiveness,
    frictionTrend,
    funnel,
    modelGov,
    forecast,
    teamForecast,
    budget,
    cohortFriction,
  ] = await Promise.all([
    getOrgSummaryWithDelta(range, canView),
    getCostByTeam(since, canView),
    getCostByRepo(since, canView),
    getCostByModel(since, canView),
    getOrgTopTools(since, canView),
    getWeeklyCostTrend(canView),
    getAnomalies(canView),
    getOrgEffectiveness(since, canView),
    getOrgFrictionTrend(since, canView),
    getOrgAdoptionFunnel(range),
    isAdmin
      ? getTeamModelGovernance(since, canView)
      : Promise.resolve(held<TeamModelGovernanceRow>([])),
    getSpendForecast(monthStart, last7Start, canView),
    getTeamSpendForecast(last7Start, canView),
    getActiveBudget(),
    getOrgCohortFriction(since),
  ]);

  const { current: summary, deltas } = summaryWithDelta;

  // Registration is what makes these claims checkable later; `SpendForecast` renders from
  // the registered objects, so a forecast that reaches the screen is on the record by
  // construction. They are made from everybody's spend, whoever reads the page
  // (`org-claims.ts`), so what this reader may see is decided here.
  const claims = await registerSpendClaims({
    budget,
    guardBaseline: await getGuardMetrics(daysAgo(range), now),
    last7Start,
    monthStart,
    now,
  });
  // Current numbers decide about the card. A claim is kept as first recorded, so one from the
  // quiet first day of a month hides itself and not the card for the rest of that month.
  const forecastIsHidden = forecast.last7Spend === null || forecast.mtdSpend === null;
  const shownClaim = (claim: RegisteredProjection) => (claimIsShown(claim, canView) ? claim : null);
  const teamClaims = shownRows(teamForecast).flatMap((t) => {
    const projection = claims.teams.get(t.teamSlug);
    return projection && claimIsShown(projection, canView)
      ? [{ projection, teamName: t.teamName, teamSlug: t.teamSlug }]
      : [];
  });

  // Projected-vs-actual for months that have already closed. Pure comparison;
  // "not yet measurable" until a closed month has enough sessions behind it.
  const closedMonths = await listClosedProjections('monthly_spend', now, 6);
  const monthRealizations = (
    await Promise.all(
      closedMonths.map(async (p) => {
        const actuals = await getSpendActuals(p.periodStart, p.periodEnd);
        return outcomeIsShown(p, actuals, canView) ? [realizeProjection(p, actuals, now)] : [];
      }),
    )
  ).flat();

  return (
    <div className="space-y-6">
      <PageHeader
        action={<DateRangePicker range={range} />}
        breadcrumb="Org"
        description={`What the org gets from AI coding agents, and what it costs · Last ${range} days · ${ORG_POPULATION}`}
        title="Dashboard"
      />

      {/* Anomaly banners */}
      {anomalies.length > 0 && (
        <div className="space-y-2">
          {anomalies.map((a) => (
            <div
              key={a.label}
              className={`rounded-lg border px-4 py-3 text-sm ${
                a.severity === 'critical'
                  ? 'border-crit-line bg-crit-soft text-crit'
                  : 'border-warn-line bg-warn-soft text-warn'
              }`}
            >
              <span className="font-semibold">{a.label}:</span> {a.message}
            </div>
          ))}
        </div>
      )}

      {/* Summary cards */}
      <div
        className={cx(
          'grid grid-cols-2 gap-4 md:grid-cols-5',
          // Five tiles in two columns leave an orphan; the last spans the row on mobile.
          '[&>:last-child]:col-span-2 md:[&>:last-child]:col-span-1',
        )}
      >
        <Stat
          label="Cost"
          value={fmtUsd(summary.totalCostUsd)}
          delta={deltas.totalCostUsd}
          deltaInverted
          sub={`vs previous ${range} days`}
        />
        <Stat
          label="Sessions"
          value={summary.sessionCount.toString()}
          delta={deltas.sessionCount}
          sub={`vs previous ${range} days`}
        />
        <Stat
          label="Active developers"
          value={summary.activeUsers.toString()}
          delta={deltas.activeUsers}
          sub={`vs previous ${range} days`}
        />
        <Stat label="Teams" value={summary.teamCount.toString()} />
        <Stat
          label="Cache hit rate"
          value={`${summary.cacheHitRate.toFixed(1)}%`}
          delta={deltas.cacheHitRate}
          sub={`vs previous ${range} days`}
        />
      </div>

      {/* Weekly cost trend */}
      {(shownRows(trend).length > 0 || trend.hidden) && (
        <Card
          title="Weekly cost trend"
          caption={`Cost of the sessions that started each week, last twelve weeks.${trend.hidden ? ' Hidden days are not counted, so a week can have cost more.' : ''}`}
          contentClassName="space-y-3"
        >
          <HeldRows empty={null} noun="day" rows={trend}>
            {(shown) => (
              <BarChart
                data={shown.map((t) => ({
                  label: fmtDayShort(new Date(t.day)),
                  values: [t.costUsd],
                }))}
                axisFormat={axisMoney}
                format={fmtUsd}
                series={['Cost']}
                xTitle="Week starting (UTC)"
                yTitle="Cost (USD)"
              />
            )}
          </HeldRows>
        </Card>
      )}

      {/* Spend forecast — every forward-looking number here is a registered
          projection (P13-006), so the card cannot show a claim that was not
          recorded. */}
      {!forecastIsHidden && claims.month && claims.rolling30d && (
        <SpendForecast
          budgetClaim={
            budget && claims.budget && claimIsShown(claims.budget, canView)
              ? {
                  budgetUsd: budget.budgetUsd,
                  projection: claims.budget,
                  windowDays: budget.windowDays,
                }
              : null
          }
          dailyRunRate={(forecast.last7Spend ?? 0) / 7}
          monthClaim={shownClaim(claims.month)}
          rolling30dClaim={shownClaim(claims.rolling30d)}
          teamClaims={teamClaims}
        />
      )}

      {forecastIsHidden && (
        <Card title="Cost forecast">
          <CardEmpty>{hiddenBecause('were active in the last 7 days or this month')}</CardEmpty>
        </Card>
      )}
      <HiddenNote noun="team" rows={teamForecast} />

      {/* …and how the closed months actually came out. */}
      <ProjectionRealization
        caption="Each month's cost projection is recorded when it is shown, then compared against what the month actually cost. A month with too few sessions is marked as not measurable."
        realizations={held(
          monthRealizations,
          closedMonths.length > monthRealizations.length
            ? { count: closedMonths.length - monthRealizations.length, names: [] }
            : undefined,
        )}
        title="Cost forecast vs actual"
      />

      {/* Adoption funnel */}
      <AdoptionFunnel funnel={funnel} />

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Cost by team */}
        <Card
          title="Cost by team (top 10)"
          caption="A person who is in two teams counts in both, so the teams can add up to more than the total."
          contentClassName="space-y-3"
        >
          <HeldRows
            empty={<CardEmpty>No team activity in this period.</CardEmpty>}
            noun="team"
            rows={teamCost}
          >
            {(shown) => (
              <Table
                columns={[
                  { label: 'Team' },
                  { align: 'right', label: 'Developers' },
                  { align: 'right', label: 'Sessions' },
                  { align: 'right', label: 'Cost' },
                ]}
              >
                {shown.slice(0, 10).map((t) => (
                  <Row key={t.teamSlug}>
                    <Cell>
                      {isAdmin ? (
                        <a href={teamHref(t.teamSlug)} className="text-accent hover:underline">
                          {t.teamName}
                        </a>
                      ) : (
                        t.teamName
                      )}
                    </Cell>
                    <Cell num className="text-text-2">
                      {t.userCount}
                    </Cell>
                    <Cell num className="text-text-2">
                      {t.sessionCount}
                    </Cell>
                    <Cell num>{fmtUsd(t.costUsd)}</Cell>
                  </Row>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>

        {/* Cost by repo */}
        <Card title="Cost by repo (top 10)" contentClassName="space-y-3">
          <HeldRows
            empty={<CardEmpty>No repo activity in this period.</CardEmpty>}
            noun="repo"
            rows={repoCost}
          >
            {(shown) => (
              <Table
                columns={[
                  { label: 'Repo' },
                  { align: 'right', label: 'Sessions' },
                  { align: 'right', label: 'Cost' },
                ]}
              >
                {shown.slice(0, 10).map((r) => (
                  <Row key={`${r.repoOwner}/${r.repoName}`}>
                    <Cell className="text-xs">
                      {r.repoOwner}/{r.repoName}
                    </Cell>
                    <Cell num className="text-text-2">
                      {r.sessionCount}
                    </Cell>
                    <Cell num>{fmtUsd(r.costUsd)}</Cell>
                  </Row>
                ))}
              </Table>
            )}
          </HeldRows>
        </Card>
      </div>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Model mix */}
        <Card title="Cost by model" contentClassName="space-y-3">
          <HeldRows
            empty={<CardEmpty>No model usage in this period.</CardEmpty>}
            noun="model"
            rows={modelCost}
          >
            {(shown) => {
              const maxCost = Math.max(...shown.map((m) => m.costUsd));
              return (
                <div className="space-y-2">
                  {shown.map((m) => {
                    // Against the largest one: a share of what is shown is not a share of the cost.
                    const pct = maxCost > 0 ? (m.costUsd / maxCost) * 100 : 0;
                    return (
                      <div key={m.model} className="space-y-1">
                        <div className="flex justify-between text-sm">
                          <span className="font-mono text-xs text-text">{m.model}</span>
                          <span className="text-text-2">{fmtUsd(m.costUsd)}</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-surface-2">
                          <div
                            className="h-full rounded-full bg-accent"
                            style={{ width: `${pct.toFixed(1)}%` }}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              );
            }}
          </HeldRows>
        </Card>

        {/* Top tools */}
        <div className="space-y-2">
          <TopTools title="Top tools" tools={tools} />
        </div>
      </div>

      {/* Per-team model governance (admin-only) */}
      {isAdmin && <ModelGovernanceTable rows={modelGov} />}

      {/* Effectiveness — aggregate only, visibility-scoped */}
      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        <FrictionDistributionChart distribution={effectiveness} title="Friction distribution" />
        <ShapeDistributionChart histogram={effectiveness.shapeMix} shapes={effectiveness.shapes} />
      </div>

      <CohortFrictionTrendChart points={frictionTrend} title="Friction trend" />
      <CohortFrictionTable rows={cohortFriction} />

      {!isAdmin && (
        <p className="text-xs text-text-3 text-center pt-4">
          You are viewing aggregate data only. Individual sessions are not accessible with your
          role.
        </p>
      )}
    </div>
  );
}
