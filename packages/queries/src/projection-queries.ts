import { Prisma, toolFailedSql, toolOutcomeKnownSql } from '@ai-agents-observability/db';

import { getPrisma } from './db';
import { CHEAP_SUITABLE_CATEGORIES } from './routing-queries';

/**
 * The READ half of the projection registry (P13-006, split by M07 / design E5).
 *
 * Everything here fetches: the registry's pure definitions (claim table, types,
 * the `RegisteredProjection` brand), the row mapper, the outcome-guard and
 * actuals queries, and `listClosedProjections`. Nothing in this module writes.
 *
 * **MCP read tools must never register projections.** The write half
 * (`registerProjections`, `realizeProjection`) lives in `packages/actions`
 * and stays a web-render side effect with a single owner. The dependency runs
 * one way only: `packages/actions` may import this module, and nothing under
 * `packages/queries/src` may import `packages/actions` (pinned by
 * `test/no-actions-import.test.ts`).
 *
 * Per-request dedupe is deliberately NOT here. This package has no `react`, so
 * `getGuardMetrics` is a plain function; apps/web's shim wraps it with React
 * `cache()` and hands the memoized version back through `ActualsDeps`.
 *
 * The actuals side answers one question: what actually happened during a
 * projection's target period? The comparison itself is the pure
 * `realizeProjection` in `packages/actions`; these queries only fetch.
 *
 * Visibility scoping mirrors the org queries these numbers sit beside
 * (`org-queries.ts`): a user who has opted out of sharing metadata with the org
 * is excluded here for the same reason they are excluded there, so a projection
 * and its realization are drawn from the same population.
 */

/** Rates and scores live in [0, 1]; spend is USD. */
export type ProjectionUnit = 'usd';

/**
 * How a claim's realized quantity relates to its baseline.
 *
 * - `level`: the projection is the value itself ("month-end spend will be $X").
 * - `reduction`: the projection is the *drop* from the baseline ("you would save
 *   $X"), so the realized quantity is `baseline − actual`.
 */
export type RealizedQuantity = 'level' | 'reduction';

export type ProjectionClaimDefinition = {
  /** Which direction of miss is good news for the reader of this claim. */
  readonly betterWhen: 'above' | 'below';
  readonly description: string;
  /**
   * Post-period volume below which no comparison is reported. Not a statistical
   * threshold — a floor beneath which a delta is obviously noise, chosen per
   * claim because a month of org spend and one model's retrieval turns are not
   * the same kind of count.
   */
  readonly minPostPeriodVolume: number;
  readonly realizedQuantity: RealizedQuantity;
  readonly unit: ProjectionUnit;
  /** What `minPostPeriodVolume` counts, for the "not yet measurable" copy. */
  readonly volumeNoun: string;
};

/**
 * The claim registry. Adding a predictive surface means adding an entry here —
 * `claimType` is `keyof typeof PROJECTION_CLAIMS`, so a claim type that is not
 * registered is a compile error rather than a string that quietly writes rows
 * nobody will ever look for.
 */
export const PROJECTION_CLAIMS = {
  budget_window_spend: {
    betterWhen: 'below',
    description: 'Projected spend over the configured budget window at the trailing run rate.',
    minPostPeriodVolume: 20,
    realizedQuantity: 'level',
    unit: 'usd',
    volumeNoun: 'sessions',
  },
  monthly_spend: {
    betterWhen: 'below',
    description: 'Projected total org spend for the calendar month, from month-to-date pace.',
    minPostPeriodVolume: 20,
    realizedQuantity: 'level',
    unit: 'usd',
    volumeNoun: 'sessions',
  },
  rolling_30d_spend: {
    betterWhen: 'below',
    description: 'Projected spend over the next 30 days at the trailing run rate.',
    minPostPeriodVolume: 20,
    realizedQuantity: 'level',
    unit: 'usd',
    volumeNoun: 'sessions',
  },
  routing_savings: {
    betterWhen: 'above',
    description:
      'Spend that would be avoided by routing a premium model’s retrieval-only turns to a cheaper tier.',
    minPostPeriodVolume: 50,
    realizedQuantity: 'reduction',
    unit: 'usd',
    volumeNoun: 'tool calls',
  },
} as const satisfies Record<string, ProjectionClaimDefinition>;

export type ProjectionClaimType = keyof typeof PROJECTION_CLAIMS;

export const PROJECTION_CLAIM_TYPES = Object.keys(PROJECTION_CLAIMS) as ProjectionClaimType[];

/**
 * The outcome guard's inputs: the three ways a "saving" can be a degradation
 * wearing a win's clothing. All in [0, 1]; null means "not measurable for this
 * segment", which is reported as such rather than treated as zero.
 */
export type GuardMetrics = {
  frictionMean: number | null;
  revertRate: number | null;
  toolErrorRate: number | null;
};

export const EMPTY_GUARD: GuardMetrics = {
  frictionMean: null,
  revertRate: null,
  toolErrorRate: null,
};

/**
 * A rise of more than this (absolute, on a [0, 1] rate) between the projection's
 * baseline and the post-period actual counts as a degradation. Deliberately
 * coarse: the guard exists to stop a win being celebrated over a visibly worse
 * outcome, not to detect small movements, and a tight threshold would flag noise
 * until nobody reads the flag.
 */
export const GUARD_RISE_THRESHOLD = 0.05;

export type ProjectionInput = {
  baselineValue: number;
  baselineWindowDays: number;
  claimType: ProjectionClaimType;
  /** Guard metrics for this segment *as of the claim*, not after it. */
  guardBaseline: GuardMetrics;
  metadata?: Record<string, unknown>;
  periodEnd: Date;
  periodStart: Date;
  /** Price table version active at claim time, when the claim depends on prices. */
  priceTableVersion?: string | null;
  projectedHigh: number;
  projectedLow: number;
  segment: string;
};

/** A projection as read back from the store. */
export type StoredProjection = ProjectionInput & {
  createdAt: Date;
  id: string;
  scorerVersions: Record<string, number>;
  unit: ProjectionUnit;
};

/**
 * The brand behind "the function that renders is the function that records": a
 * claim component's props ask for this type, and only `recordProjection(s)`
 * returns one.
 *
 * **What this actually guarantees, precisely.** A `StoredProjection` — or any
 * object literal — is *not* assignable to `RegisteredProjection`, so a call site
 * cannot pass an unrecorded claim to a claim component by accident, and cannot
 * construct one by writing out the fields. That is the failure this is here to
 * prevent, and the compile-time assertion below pins it. (That assertion lives in
 * this file rather than in `test/` because `apps/web`'s tsconfig typechecks only
 * `src/**`, so a `.test-d.ts` under `test/` would never actually run.)
 *
 * **What it does not guarantee.** `RegisteredProjection` is structurally a
 * subtype of `StoredProjection`, so TypeScript permits a single narrowing
 * assertion — `stored as RegisteredProjection` compiles, with no
 * `as unknown as` needed. An earlier version of this comment claimed otherwise;
 * it was wrong. The brand is a guard rail against the accident, and a visible
 * `as RegisteredProjection` in a diff is the review signal. It is not a
 * capability boundary, and nothing here should be read as one.
 */
declare const registeredBrand: unique symbol;

export type RegisteredProjection = StoredProjection & { readonly [registeredBrand]: true };

/**
 * Compile-time pin for the guarantee above: an unbranded `StoredProjection` must
 * NOT be assignable to `RegisteredProjection`. If the brand is ever removed, this
 * fails `bun run typecheck` instead of quietly widening what a claim component
 * accepts.
 */
type AssertTrue<T extends true> = T;
export type StoredIsNotRegistered = AssertTrue<
  StoredProjection extends RegisteredProjection ? false : true
>;

/** What actually happened during the projection's target period. */
export type PostPeriodActuals = {
  /** The measured quantity in the claim's unit (a level, not a delta). */
  actualValue: number;
  /** People behind it, for the small-group rule. */
  developers: number;
  guard: GuardMetrics;
  /** Rows behind `actualValue`, checked against the claim's volume floor. */
  volume: number;
};

export type RealizationStatus =
  | 'above_range'
  | 'below_range'
  | 'not_yet_measurable'
  | 'period_open'
  | 'within_range';

export type GuardBreach = {
  after: number;
  before: number;
  metric: keyof GuardMetrics;
};

export type Realization = {
  /** The measured level, or null when nothing is measurable yet. */
  actualValue: number | null;
  /** Which guard metrics rose past the threshold over the period. */
  guardBreaches: GuardBreach[];
  /** Guard metrics that could not be measured — reported, never assumed benign. */
  guardUnavailable: (keyof GuardMetrics)[];
  /**
   * True when the realization must not be presented as a win: outcomes for this
   * segment got measurably worse over the same period. Set independently of
   * whether the number came in — a "saving" beside a rising revert rate is the
   * exact case P10-006 was written to catch.
   */
  outcomeFlagged: boolean;
  projection: StoredProjection;
  /** Plain-language account of the status, for display and for tests to assert. */
  reason: string;
  /** The realized quantity compared against the range (level or reduction). */
  realizedValue: number | null;
  status: RealizationStatus;
  /** Whether the claim came true in the direction that favours the reader. */
  wentBetterThanClaimed: boolean;
};

export function toStored(row: {
  baselineValue: number;
  baselineWindowDays: number;
  claimType: string;
  createdAt: Date;
  guardBaseline: Prisma.JsonValue;
  id: string;
  metadata: Prisma.JsonValue;
  periodEnd: Date;
  periodStart: Date;
  priceTableVersion: string | null;
  projectedHigh: number;
  projectedLow: number;
  scorerVersions: Prisma.JsonValue;
  segment: string;
  unit: string;
}): StoredProjection {
  const guard = (row.guardBaseline ?? {}) as Partial<GuardMetrics>;
  return {
    baselineValue: row.baselineValue,
    baselineWindowDays: row.baselineWindowDays,
    claimType: row.claimType as ProjectionClaimType,
    createdAt: row.createdAt,
    guardBaseline: {
      frictionMean: guard.frictionMean ?? null,
      revertRate: guard.revertRate ?? null,
      toolErrorRate: guard.toolErrorRate ?? null,
    },
    id: row.id,
    metadata: (row.metadata ?? {}) as Record<string, unknown>,
    periodEnd: row.periodEnd,
    periodStart: row.periodStart,
    priceTableVersion: row.priceTableVersion,
    projectedHigh: row.projectedHigh,
    projectedLow: row.projectedLow,
    scorerVersions: (row.scorerVersions ?? {}) as Record<string, number>,
    segment: row.segment,
    unit: row.unit as ProjectionUnit,
  };
}

/**
 * Injection seam for the guard fetch. A host that wants per-request dedupe (web)
 * passes its memoized `getGuardMetrics`; everyone else gets the plain query.
 */
export type ActualsDeps = {
  guardMetrics?: (from: Date, to: Date) => Promise<GuardMetrics>;
};

/** Only the org population is in scope; these are org-level surfaces. */
const ORG_VISIBLE = Prisma.sql`COALESCE(vp.share_metadata_with_org, true) = true`;

/**
 * The outcome guard's raw inputs over a window: mean session friction, tool-error
 * rate, and the revert rate of PRs merged in that window.
 *
 * Measured at org level rather than per segment, deliberately. A routing change
 * is an org-wide configuration decision and a session touches several models, so
 * there is no honest per-model attribution of "did outcomes get worse" — and
 * inventing one would make the guard look more precise than it is. Null for a
 * metric with no rows behind it: "not measurable" is reported as itself, never
 * as a benign zero.
 */
export async function getGuardMetrics(from: Date, to: Date): Promise<GuardMetrics> {
  const db = getPrisma();
  const [sessionRows, prRows] = await Promise.all([
    db.$queryRaw<{ friction_mean: number | null; known_calls: bigint; tool_errors: bigint }[]>(
      Prisma.sql`
        -- Calls whose outcome is known, not sessions.tool_call_count: an agent that
        -- never reports an exit status is not measurable, and must not read as 0%.
        WITH outcomes AS (
          SELECT COUNT(*) FILTER (WHERE ${toolOutcomeKnownSql('e')}) AS known_calls,
                 COUNT(*) FILTER (WHERE ${toolFailedSql('e')})       AS tool_errors
          FROM interactive_events e
          JOIN users u ON u.id = e.user_id AND u.deactivated_at IS NULL
          LEFT JOIN visibility_policies vp ON vp.user_id = u.id
          WHERE e.ts >= ${from}
            AND e.ts < ${to}
            AND e.event_type = 'PostToolUse'
            AND e.tool_name IS NOT NULL
            AND ${ORG_VISIBLE}
        )
        SELECT
          AVG(s.friction_score)                   AS friction_mean,
          (SELECT known_calls FROM outcomes)      AS known_calls,
          (SELECT tool_errors FROM outcomes)      AS tool_errors
        FROM interactive_sessions s
        JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
        LEFT JOIN visibility_policies vp ON vp.user_id = u.id
        WHERE s.started_at >= ${from}
          AND s.started_at < ${to}
          AND ${ORG_VISIBLE}
      `,
    ),
    // run-kind-exempt: pull_requests are outcomes of work, not runs — the table
    // carries no run_kind and joining sessions to filter it would drop every PR
    // whose contributing sessions predate the window.
    db.$queryRaw<{ merged: bigint; reverted: bigint }[]>(Prisma.sql`
      SELECT
        COUNT(*)                                            AS merged,
        COUNT(*) FILTER (WHERE pr.reverted_at IS NOT NULL)  AS reverted
      FROM pull_requests pr
      WHERE pr.state = 'MERGED'
        AND pr.merged_at >= ${from}
        AND pr.merged_at < ${to}
    `),
  ]);

  const known = Number(sessionRows[0]?.known_calls ?? 0);
  const errors = Number(sessionRows[0]?.tool_errors ?? 0);
  const merged = Number(prRows[0]?.merged ?? 0);
  const reverted = Number(prRows[0]?.reverted ?? 0);

  return {
    frictionMean: sessionRows[0]?.friction_mean ?? null,
    revertRate: merged > 0 ? reverted / merged : null,
    toolErrorRate: known > 0 ? errors / known : null,
  };
}

/**
 * Total spend and session volume in a window — the actual behind a
 * `monthly_spend` / `rolling_30d_spend` claim. `teamSlug` narrows to one team's
 * members for the per-team forecasts on the same card.
 */
export async function getSpendActuals(
  from: Date,
  to: Date,
  teamSlug?: string,
  deps: ActualsDeps = {},
): Promise<PostPeriodActuals> {
  const teamJoin = teamSlug
    ? Prisma.sql`
        JOIN team_members tm ON tm.user_id = u.id AND tm.left_at IS NULL
        JOIN teams t ON t.id = tm.team_id AND t.github_slug = ${teamSlug}
      `
    : Prisma.empty;

  const rows = await getPrisma().$queryRaw<
    { developers: bigint; session_count: bigint; total_cost: number }[]
  >(
    Prisma.sql`
      SELECT
        COALESCE(SUM(s.total_cost_usd), 0) AS total_cost,
        COUNT(*)                           AS session_count,
        COUNT(DISTINCT s.user_id)          AS developers
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      ${teamJoin}
      WHERE s.started_at >= ${from}
        AND s.started_at < ${to}
        AND ${ORG_VISIBLE}
    `,
  );

  return {
    actualValue: Number(rows[0]?.total_cost ?? 0),
    developers: Number(rows[0]?.developers ?? 0),
    guard: await (deps.guardMetrics ?? getGuardMetrics)(from, to),
    volume: Number(rows[0]?.session_count ?? 0),
  };
}

/**
 * Premium-model spend on retrieval-only tool categories in a window — the actual
 * behind a `routing_savings` claim. The claim was "move this spend to a cheaper
 * tier"; the realized reduction is therefore `baseline − this`, computed by
 * `realizeProjection`, so this function stays a plain measurement.
 *
 * The category set comes from `routing-queries.ts` rather than being restated,
 * so the projection and its check can never disagree about what "retrieval-only"
 * means.
 *
 * It measures the SAME quantity the claim was registered from — the P14-005
 * redistribution documented on `getOrgModelRoutingBreakdown` (org-queries.ts):
 * the model off the issuing turn's `Stop`, the dollars off the tool row's
 * `attributed_cost_usd`. If the baseline and the actual ever came from two
 * different lenses, every realization would report a saving or a regression that
 * is purely a change of measure.
 *
 * `actualValue` stays a number rather than going nullable: `realizeProjection`
 * takes a measurement, and a window with no attribution is reported through
 * `volume` (the call count), which is zero exactly when nothing was measured.
 */
// The visibility join below is not decoration. This function shipped without it
// while both of its siblings carried it, and the file header three screens up
// promises the opposite: "a user who has opted out of sharing metadata with the
// org is excluded here ... so a projection and its realization are drawn from the
// same population". They were not.
//
// The leak is by difference, not by row. This returns two org-wide scalars, but
// /org/models renders it beside `getOrgModelRoutingBreakdown`, which IS scoped —
// so `ungated actual − gated baseline` is the spend of exactly the non-consenting
// users, for that model and window. With one opted-out developer, that difference
// is one named person's spend, tracked week over week, visible to a role
// (VIEWER_AGGREGATE) defined as never seeing individuals.
//
// It is also a correctness fix: comparing an ungated actual against a gated
// baseline overstated actual spend and therefore understated realized savings on
// every closed routing claim.
export async function getRoutingActuals(
  model: string,
  from: Date,
  to: Date,
  deps: ActualsDeps = {},
): Promise<PostPeriodActuals> {
  const categories = Prisma.join([...CHEAP_SUITABLE_CATEGORIES]);
  const rows = await getPrisma().$queryRaw<
    { call_count: bigint; cheap_cost: string | null; developers: bigint }[]
  >(
    Prisma.sql`
      SELECT
        SUM(tool.attributed_cost_usd)::text AS cheap_cost,
        COUNT(*)                            AS call_count,
        COUNT(DISTINCT tool.user_id)        AS developers
      FROM interactive_events tool
      JOIN users u ON u.id = tool.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      JOIN interactive_events turn
        ON turn.session_id  = tool.session_id
       AND turn.event_id    = tool.parent_event_id
       AND turn.ts         >= ${from}
       AND turn.ts         <  ${to}
       AND turn.event_type  = 'Stop'
       AND turn.model       = ${model}
      WHERE tool.ts >= ${from}
        AND tool.ts < ${to}
        AND tool.event_type = 'PostToolUse'
        AND tool.tool_category IN (${categories})
        AND ${ORG_VISIBLE}
    `,
  );

  return {
    actualValue: Number(rows[0]?.cheap_cost ?? 0),
    developers: Number(rows[0]?.developers ?? 0),
    guard: await (deps.guardMetrics ?? getGuardMetrics)(from, to),
    volume: Number(rows[0]?.call_count ?? 0),
  };
}

/**
 * Prior projections of one claim whose target period has closed — the input to
 * the realization panels. Ordered newest-first.
 */
export async function listClosedProjections(
  claimType: ProjectionClaimType,
  now: Date,
  limit = 12,
): Promise<StoredProjection[]> {
  const rows = await getPrisma().projection.findMany({
    orderBy: { periodStart: 'desc' },
    take: limit,
    where: { claimType, periodEnd: { lte: now } },
  });
  return rows.map(toStored);
}
