import { getModelPolicies } from './model-policy';
import {
  type getActiveBudget,
  getOrgModelRoutingBreakdown,
  getSpendForecast,
  getTeamSpendForecast,
  type OrgRoutingRow,
} from './org-queries';
import type { GuardMetrics, ProjectionInput, RegisteredProjection } from './projections';
import { rangeFrom, recordProjections, startOfUtcDay } from './projections';
import { computeRoutingRecommendations, type RoutingRecommendation } from './routing-queries';
import { groupIsShown, type Held, shownRows } from './small-groups';

/**
 * Registers the forecasts of the org pages.
 *
 * The first claim for a period is kept and later compared with what everybody spent. So a
 * claim is always made from everybody's numbers, whoever opened the page: these functions
 * read them on their own and take no reader. What the reader may see is decided afterwards,
 * from the claim: `claimIsShown`.
 */

const DAY_MS = 86_400_000;

/** The window a routing-savings claim covers, matching the "/ mo" the page advertises. */
export const ROUTING_CLAIM_DAYS = 30;

/**
 * Whether this reader may see a claim. It records how many developers were behind it. One
 * from before that was recorded may be about a single person, so it is hidden.
 */
export function claimIsShown(
  claim: { metadata?: Record<string, unknown> },
  canViewIndividuals: boolean,
): boolean {
  const { developers } = claim.metadata ?? {};
  return canViewIndividuals || (typeof developers === 'number' && groupIsShown(developers, false));
}

/**
 * A closed claim shows what the period cost as well. Nobody active is hidden too: the claim
 * itself was about somebody.
 */
export function outcomeIsShown(
  claim: { metadata?: Record<string, unknown> },
  actuals: { developers: number },
  canViewIndividuals: boolean,
): boolean {
  return (
    canViewIndividuals ||
    (claimIsShown(claim, false) &&
      actuals.developers > 0 &&
      groupIsShown(actuals.developers, false))
  );
}

function toProjected(range: { high: number; low: number }) {
  return { projectedHigh: range.high, projectedLow: range.low };
}

export type SpendClaims = {
  budget: RegisteredProjection | undefined;
  month: RegisteredProjection | undefined;
  rolling30d: RegisteredProjection | undefined;
  /** By team slug. */
  teams: Map<string, RegisteredProjection>;
};

/**
 * Two independent estimators of the same quantity, a trailing-7d run rate (reacts fast) and
 * a month-to-date pace (smooths weekend dips). Their spread is the range (P13-006).
 */
export async function registerSpendClaims(opts: {
  budget: Awaited<ReturnType<typeof getActiveBudget>>;
  guardBaseline: GuardMetrics;
  last7Start: Date;
  monthStart: Date;
  now: Date;
}): Promise<SpendClaims> {
  const { budget, guardBaseline, last7Start, monthStart, now } = opts;
  const [org, teamRows] = await Promise.all([
    getSpendForecast(monthStart, last7Start, true),
    getTeamSpendForecast(last7Start, true),
  ]);
  const teams = shownRows(teamRows);
  const last7Spend = org.last7Spend ?? 0;
  const mtdSpend = org.mtdSpend ?? 0;
  const dayOfMonth = now.getDate();
  const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
  const daysLeft = Math.max(0, daysInMonth - dayOfMonth);
  const dailyRunRate = last7Spend / 7;
  const mtdDailyRate = mtdSpend / dayOfMonth;

  // Claim periods are UTC so the unique key is stable regardless of where the server
  // thinks it is; the display maths stays on the local calendar.
  const periodStart = startOfUtcDay(now);
  const inDays = (days: number) => new Date(periodStart.getTime() + days * DAY_MS);
  const metadata = { developers: Math.min(org.last7Users, org.mtdUsers) };
  const week = { baselineValue: last7Spend, baselineWindowDays: 7, guardBaseline, periodStart };

  const inputs: ProjectionInput[] = [
    {
      baselineValue: mtdSpend,
      baselineWindowDays: dayOfMonth,
      claimType: 'monthly_spend',
      guardBaseline,
      metadata,
      periodEnd: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)),
      periodStart: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)),
      ...toProjected(
        rangeFrom([mtdSpend + mtdDailyRate * daysLeft, mtdSpend + dailyRunRate * daysLeft]),
      ),
      segment: 'org',
    },
    {
      ...week,
      claimType: 'rolling_30d_spend',
      metadata,
      periodEnd: inDays(30),
      ...toProjected(rangeFrom([dailyRunRate * 30, mtdDailyRate * 30])),
      segment: 'org',
    },
    // One estimator each, so their range is the minimum band: narrower would overstate
    // what a single week of one team's spend can support.
    ...teams.map((t) => ({
      ...week,
      baselineValue: t.last7Spend,
      claimType: 'rolling_30d_spend' as const,
      metadata: { developers: t.developers },
      periodEnd: inDays(30),
      ...toProjected(rangeFrom([(t.last7Spend / 7) * 30])),
      segment: `team:${t.teamSlug}`,
    })),
  ];
  if (budget) {
    inputs.push({
      ...week,
      claimType: 'budget_window_spend',
      metadata: { ...metadata, budgetUsd: budget.budgetUsd, windowDays: budget.windowDays },
      periodEnd: inDays(budget.windowDays),
      ...toProjected(rangeFrom([dailyRunRate * budget.windowDays])),
      segment: 'org',
    });
  }

  const registered = await recordProjections(inputs);
  const find = (claimType: string, segment: string) =>
    registered.find((p) => p.claimType === claimType && p.segment === segment);
  return {
    budget: find('budget_window_spend', 'org'),
    month: find('monthly_spend', 'org'),
    rolling30d: find('rolling_30d_spend', 'org'),
    teams: new Map(
      teams.flatMap((t) => {
        const claim = find('rolling_30d_spend', `team:${t.teamSlug}`);
        return claim ? [[t.teamSlug, claim] as const] : [];
      }),
    ),
  };
}

export type RoutingClaim = {
  projection: RegisteredProjection;
  recommendations: RoutingRecommendation[];
};

/**
 * Registers every routing recommendation, and returns the claims with the rows they were
 * made from.
 *
 * One claim per MODEL, not per (agent, model): `getRoutingActuals` measures
 * `model = segment` across the org, so a segment of `agent:model` would match no rows and
 * never be measurable. Recommendations that share a model id are one claim whose range is
 * the sum of theirs, which also keeps the total from counting the same model twice.
 */
export async function registerRoutingClaims(opts: {
  guardBaseline: GuardMetrics;
  now: Date;
  rangeDays: number;
  since: Date;
}): Promise<{ claims: RoutingClaim[]; rows: Held<OrgRoutingRow> }> {
  const { guardBaseline, now, rangeDays, since } = opts;
  const allRows = await getOrgModelRoutingBreakdown(since, true);
  const rows = shownRows(allRows);
  const policies = await getModelPolicies(rows.map((r) => r.agentType));
  const byModel = new Map<string, RoutingRecommendation[]>();
  for (const rec of computeRoutingRecommendations(rows, rangeDays, policies).recommendations) {
    byModel.set(rec.model, [...(byModel.get(rec.model) ?? []), rec]);
  }

  const periodStart = startOfUtcDay(now);
  const toMonthly = rangeDays > 0 ? 30 / rangeDays : 0;
  const registered = await recordProjections(
    [...byModel].map(([model, recs]) => {
      // The smallest part: the claim minus the other parts is that one.
      const parts = recs.flatMap((rec) =>
        rows.filter(
          (r) =>
            r.model === model &&
            r.agentType === rec.agentType &&
            rec.topCategories.some((c) => c.category === r.toolCategory),
        ),
      );
      return {
        // The observed retrieval spend the claim is measured against, normalized to the
        // same monthly basis as the projected saving.
        baselineValue: recs.reduce((s, r) => s + r.cheapCategorySpend, 0) * toMonthly,
        baselineWindowDays: rangeDays,
        claimType: 'routing_savings' as const,
        guardBaseline,
        // Per-agent provenance, so a later check can tell "the routing worked" apart from
        // "an admin re-tiered the model in between".
        metadata: {
          agents: recs.map((r) => ({
            agentType: r.agentType,
            confidence: r.confidence,
            exampleTargetModel: r.exampleTargetModel,
            targetTier: r.targetTier,
            tier: r.tier,
          })),
          developers: Math.min(...parts.map((r) => r.developers)),
        },
        periodEnd: new Date(periodStart.getTime() + ROUTING_CLAIM_DAYS * DAY_MS),
        periodStart,
        // A recommendation only exists when the model AND a cheaper target are priced, so
        // every routing claim is price-derived; the check replays against the same table
        // rather than measuring a repricing as a routing result.
        priceTableVersion: 'ingest:current',
        projectedHigh: recs.reduce((s, r) => s + r.monthlySavingHigh, 0),
        projectedLow: recs.reduce((s, r) => s + r.monthlySavingLow, 0),
        segment: model,
      };
    }),
  );
  const claims = [...byModel].flatMap(([model, recommendations]) => {
    const projection = registered.find((p) => p.segment === model);
    return projection ? [{ projection, recommendations }] : [];
  });
  return { claims, rows: allRows };
}

/**
 * The claims this reader may see. `shown` is what the reader's own rows recommend: a claim
 * that rests on more than those would give the rest away.
 */
export function visibleRoutingClaims(
  claims: RoutingClaim[],
  shown: RoutingRecommendation[],
  canViewIndividuals: boolean,
): RoutingClaim[] {
  if (canViewIndividuals) {
    return claims;
  }
  const keyOf = (r: RoutingRecommendation) =>
    `${r.agentType}:${r.model}:${r.cheapCategoryCalls}:${r.topCategories.length}`;
  const keys = new Set(shown.map(keyOf));
  return claims.filter(
    (c) =>
      claimIsShown(c.projection, false) && c.recommendations.every((rec) => keys.has(keyOf(rec))),
  );
}
