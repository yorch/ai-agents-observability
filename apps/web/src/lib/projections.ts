import { registerProjections } from '@ai-agents-observability/actions';
import type {
  ProjectionInput,
  RegisteredProjection,
} from '@ai-agents-observability/queries/projection-queries';

import { getPrisma } from './prisma';

/**
 * Web shim over the split projection registry (M07).
 *
 * The claim table, types and read queries live in `packages/queries`
 * (`projection-queries`); `realizeProjection` and the writer live in
 * `packages/actions` (`projections`). This file re-exports them under the
 * historical `@/lib/projections` path and binds the writer to web's guarded
 * Prisma client, so pages keep calling `recordProjections(inputs)` on render
 * with identical behaviour. MCP tools never import this file.
 */
export { realizeProjection } from '@ai-agents-observability/actions';
export {
  EMPTY_GUARD,
  GUARD_RISE_THRESHOLD,
  type GuardBreach,
  type GuardMetrics,
  type PostPeriodActuals,
  PROJECTION_CLAIM_TYPES,
  PROJECTION_CLAIMS,
  type ProjectionClaimDefinition,
  type ProjectionClaimType,
  type ProjectionInput,
  type ProjectionUnit,
  type Realization,
  type RealizationStatus,
  type RealizedQuantity,
  type RegisteredProjection,
  type StoredIsNotRegistered,
  type StoredProjection,
} from '@ai-agents-observability/queries/projection-queries';
export { listClosedProjections } from './projection-queries';

/** Records a batch of claims through web's guarded client. See `registerProjections`. */
export function recordProjections(inputs: ProjectionInput[]): Promise<RegisteredProjection[]> {
  return registerProjections(getPrisma(), inputs);
}

/** Single-claim convenience over `recordProjections`. */
export async function recordProjection(input: ProjectionInput): Promise<RegisteredProjection> {
  const [only] = await recordProjections([input]);
  // recordProjections returns one row per input — the stored claim, which for a
  // repeat call is the one made first. Throwing rather than asserting non-null:
  // an empty result would mean the read-back found neither an existing claim nor
  // the one just inserted.
  if (!only) {
    throw new Error(`Failed to record projection for claim ${input.claimType}`);
  }
  return only;
}

/**
 * UTC midnight of a date. Rolling-window claims re-render constantly; without a
 * truncated `period_start` the unique key would admit a new row per page view
 * and the registry would fill with near-duplicates of the same claim.
 */
export function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/**
 * Minimum width of a projected range, as a fraction of its midpoint.
 *
 * A claim built from a single estimator has no spread to report, and the
 * temptation is then to write the point estimate into both ends — which is a
 * point estimate wearing a range's clothing, and reads to a user as far more
 * precision than a trailing-run-rate extrapolation has. Every range is widened
 * to at least this, so "range, not point estimate" is a property of the data
 * rather than of the caller remembering.
 */
export const MIN_RANGE_FRACTION = 0.25;

/**
 * Builds a projected range from one or more independent estimators of the same
 * quantity — e.g. a trailing run rate and a month-to-date pace. Their spread is
 * the honest uncertainty; where they agree (or there is only one), the range is
 * widened to `MIN_RANGE_FRACTION` of the midpoint.
 */
export function rangeFrom(estimates: number[]): { high: number; low: number } {
  const usable = estimates.filter((n) => Number.isFinite(n));
  if (usable.length === 0) {
    return { high: 0, low: 0 };
  }
  const low = Math.min(...usable);
  const high = Math.max(...usable);
  const mid = (low + high) / 2;
  const minWidth = Math.abs(mid) * MIN_RANGE_FRACTION;
  if (high - low >= minWidth) {
    return { high, low };
  }
  return { high: mid + minWidth / 2, low: Math.max(0, mid - minWidth / 2) };
}
