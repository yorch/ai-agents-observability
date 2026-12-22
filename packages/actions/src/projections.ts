import type { Prisma, PrismaClient } from '@ai-agents-observability/db';
import {
  GUARD_RISE_THRESHOLD,
  type GuardBreach,
  type GuardMetrics,
  type PostPeriodActuals,
  PROJECTION_CLAIMS,
  type ProjectionInput,
  type Realization,
  type RealizationStatus,
  type RegisteredProjection,
  type StoredProjection,
  toStored,
} from '@ai-agents-observability/queries/projection-queries';
import { SCORER_NAMES, SCORERS } from '@ai-agents-observability/schemas';

/**
 * The WRITE half of the projection registry (P13-006, split by M07 / design E5).
 *
 * `registerProjections(db, inputs)` persists claims and hands back the
 * `RegisteredProjection` objects a claim surface renders from;
 * `realizeProjection` is the pure comparison of a stored claim against its
 * period's actuals. The read half (claim table, types, actuals queries,
 * `listClosedProjections`) lives in `@ai-agents-observability/queries`.
 *
 * Takes the guarded Prisma client directly rather than an `ActionCtx`: the
 * ctx-based action layer (M08) is not required here. Web pages keep calling
 * this on render, so behaviour is unchanged.
 *
 * **MCP read tools must never call `registerProjections`.** A GET that inserts
 * rows is the write-on-GET finding (design 4.4); the single owner of
 * registration is the web render path. `packages/queries/src` must not import
 * this package, and a test asserts it.
 */

function guardBreaches(before: GuardMetrics, after: GuardMetrics) {
  const breaches: GuardBreach[] = [];
  const unavailable: (keyof GuardMetrics)[] = [];
  for (const metric of ['frictionMean', 'revertRate', 'toolErrorRate'] as const) {
    const b = before[metric];
    const a = after[metric];
    if (b === null || a === null) {
      unavailable.push(metric);
      continue;
    }
    if (a - b > GUARD_RISE_THRESHOLD) {
      breaches.push({ after: a, before: b, metric });
    }
  }
  return { breaches, unavailable };
}

/**
 * Compares one stored projection against the actuals of its target period.
 *
 * Pure — the whole point. Everything time- or data-dependent is a parameter, so
 * the interesting cases (open period, thin data, a win with a rising revert
 * rate) are unit tests rather than something you can only see in production
 * once a month has closed.
 *
 * `actuals` is nullable because "no rows at all" and "not enough rows" are the
 * same answer: not yet measurable.
 */
export function realizeProjection(
  projection: StoredProjection,
  actuals: PostPeriodActuals | null,
  now: Date,
): Realization {
  const claim = PROJECTION_CLAIMS[projection.claimType];
  const base: Omit<Realization, 'reason' | 'status'> = {
    actualValue: null,
    guardBreaches: [],
    guardUnavailable: [],
    outcomeFlagged: false,
    projection,
    realizedValue: null,
    wentBetterThanClaimed: false,
  };

  if (now < projection.periodEnd) {
    return {
      ...base,
      reason: 'The period this projection covers has not closed yet.',
      status: 'period_open',
    };
  }
  if (actuals === null || actuals.volume < claim.minPostPeriodVolume) {
    const seen = actuals?.volume ?? 0;
    return {
      ...base,
      reason: `Not yet measurable — ${seen} ${claim.volumeNoun} in the period, ${claim.minPostPeriodVolume} needed before a delta means anything.`,
      status: 'not_yet_measurable',
    };
  }

  const realizedValue =
    claim.realizedQuantity === 'reduction'
      ? projection.baselineValue - actuals.actualValue
      : actuals.actualValue;

  const status: RealizationStatus =
    realizedValue < projection.projectedLow
      ? 'below_range'
      : realizedValue > projection.projectedHigh
        ? 'above_range'
        : 'within_range';

  const { breaches, unavailable } = guardBreaches(projection.guardBaseline, actuals.guard);
  const wentBetterThanClaimed =
    claim.betterWhen === 'above' ? status === 'above_range' : status === 'below_range';

  const guardNote =
    breaches.length > 0
      ? ` Outcomes worsened over the same period (${breaches.map((b) => b.metric).join(', ')}) — this is not a clean win.`
      : '';

  const rangeNote =
    status === 'within_range'
      ? 'Realized inside the projected range.'
      : status === 'above_range'
        ? 'Realized above the projected range.'
        : 'Realized below the projected range.';

  return {
    ...base,
    actualValue: actuals.actualValue,
    guardBreaches: breaches,
    guardUnavailable: unavailable,
    // Flagged whenever outcomes degraded, regardless of which way the number
    // went: the guard's job is to make sure a degradation is never invisible
    // behind a favourable headline number.
    outcomeFlagged: breaches.length > 0,
    realizedValue,
    reason: `${rangeNote}${guardNote}`,
    status,
    wentBetterThanClaimed,
  };
}

/**
 * The versions active whenever a claim is recorded. Recorded on every projection
 * so realization can tell "the recommendation worked" apart from "we re-tuned
 * the scorer between the claim and the check".
 *
 * Derived from the registry rather than listed, so a new scorer is covered by a
 * claim's provenance the moment it exists. A hand-written pair went stale twice
 * over: the guard metrics a claim records already depend on more scorers than
 * the two that were named, and a realization replayed against an unrecorded
 * version cannot tell a re-tune from a result.
 *
 * The judge's registry version is a floor rather than its true identity (see
 * `SCORERS`), so what lands here is "the judge revision the registry knew about
 * at claim time" — still the right provenance for a claim, which is made by a
 * page and not by a judge.
 */
function activeScorerVersions(): Record<string, number> {
  return Object.fromEntries(SCORER_NAMES.map((name) => [name, SCORERS[name].version]));
}

/**
 * Records a batch of claims and hands back the registered objects a claim
 * surface renders from.
 *
 * **First claim wins** on `(claim_type, segment, period_start)`, and is never
 * rewritten — see the comment in the body for why that is a correctness rule and
 * not a preference. Callers day-truncate `periodStart` for rolling windows so
 * that key has something stable to bite on (see `startOfUtcDay`).
 *
 * Ranges are normalized rather than validated away — a caller that passes them
 * the wrong way round gets a valid range, not a claim that renders backwards.
 *
 * A claim of nothing (no spend behind it yet) is not recorded: first-claim-wins would
 * keep a new install's forecast at $0 until the period ends. One stored by an earlier
 * version gives way to the first real claim for its period.
 *
 * Returns the registered claims in input order, without the inputs that claimed nothing,
 * so match a claim to its input by `claimType` and `segment`, not by position.
 */
export async function registerProjections(
  db: PrismaClient,
  allInputs: ProjectionInput[],
): Promise<RegisteredProjection[]> {
  const inputs = allInputs.filter((i) => Math.max(i.projectedLow, i.projectedHigh) > 0);
  if (inputs.length === 0) {
    return [];
  }
  const scorerVersions = activeScorerVersions();

  // A projection is a claim made at a point in time, so the FIRST claim for a
  // (claim, segment, period) wins and is never rewritten. Two reasons, and the
  // second is the important one:
  //
  //  - Correctness. These pages re-render on every request, and the calendar-month
  //    claim keys on the month start. An upsert would rewrite that row on every
  //    view, so the "projection" compared against actuals at month end would be
  //    the estimate made on the last day of the month — when it already knew the
  //    answer. The claim would validate itself and always look accurate.
  //  - Cost. force-dynamic pages wrote one row per claim per request. Now a repeat
  //    view is a single read.
  //
  // A claim that was wrong stays on the record. That is the point of a registry
  // whose job is "what did we say at the time".
  const keyOf = (row: { claimType: string; periodStart: Date; segment: string }) =>
    `${row.claimType}\u0000${row.segment}\u0000${row.periodStart.toISOString()}`;

  const keys = inputs.map((input) => ({
    claimType: input.claimType,
    periodStart: input.periodStart,
    segment: input.segment,
  }));
  const existing = await db.projection.findMany({ where: { OR: keys } });
  const empty = existing.filter((row) => Number(row.projectedHigh) <= 0);
  if (empty.length > 0) {
    await db.projection.deleteMany({ where: { id: { in: empty.map((row) => row.id) } } });
  }
  const seen = new Set(existing.filter((row) => !empty.includes(row)).map(keyOf));

  const fresh = inputs.filter((input) => !seen.has(keyOf(input)));

  if (fresh.length > 0) {
    await db.projection.createMany({
      data: fresh.map((input) => {
        const claim = PROJECTION_CLAIMS[input.claimType];
        return {
          baselineValue: input.baselineValue,
          baselineWindowDays: input.baselineWindowDays,
          claimType: input.claimType,
          guardBaseline: { ...input.guardBaseline } as Prisma.InputJsonValue,
          metadata: (input.metadata ?? {}) as Prisma.InputJsonValue,
          periodEnd: input.periodEnd,
          periodStart: input.periodStart,
          priceTableVersion: input.priceTableVersion ?? null,
          projectedHigh: Math.max(input.projectedLow, input.projectedHigh),
          projectedLow: Math.min(input.projectedLow, input.projectedHigh),
          scorerVersions: scorerVersions as Prisma.InputJsonValue,
          segment: input.segment,
          unit: claim.unit,
        };
      }),
      // Concurrent renders race on the same key; the loser simply reads it back.
      skipDuplicates: true,
    });
  }

  // Read back rather than trusting the write: for a key that already existed the
  // stored claim is the one that matters, and `createMany` returns a count, not
  // rows. Re-keyed into input order so callers can pair a claim with the
  // recommendation it came from by position.
  const rows = await db.projection.findMany({ where: { OR: keys } });
  const byKey = new Map(rows.map((row) => [keyOf(row), row]));

  return inputs.flatMap((input) => {
    const row = byKey.get(keyOf(input));
    return row === undefined ? [] : [toStored(row) as RegisteredProjection];
  });
}
