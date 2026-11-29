import {
  type ActualsDeps,
  type GuardMetrics,
  getGuardMetrics as getGuardMetricsUncached,
  getRoutingActuals as getRoutingActualsBase,
  getSpendActuals as getSpendActualsBase,
  type PostPeriodActuals,
} from '@ai-agents-observability/queries/projection-queries';
import { cache } from 'react';

import './queries-config';

export { listClosedProjections } from '@ai-agents-observability/queries/projection-queries';

/**
 * Web shim over `packages/queries/src/projection-queries.ts` (M07).
 *
 * The queries are plain functions there (no `react` in that package). This file
 * restores the per-request dedupe the page relied on.
 *
 * The realization panels map an actuals fetch over every closed claim, and each
 * actuals fetch needs the guard for its period. But the guard is **org-level** —
 * it takes no segment — and claims recorded together share a period, so M
 * segments would re-run the same two aggregates M times per page view on a
 * `force-dynamic` page.
 *
 * Keyed on `getTime()` rather than on the `Date` objects themselves: each closed
 * projection carries its own `Date` instances, so identity-based memoization
 * (React's `cache` on the function directly) would miss every one of them.
 *
 * `cache` scopes the map to a single request, which is the only correct lifetime
 * here — a process-wide map would serve one request's org metrics to the next.
 * Outside a React request scope it degrades to no memoization, never to a stale
 * answer.
 */
const guardMemo = cache((): Map<string, Promise<GuardMetrics>> => new Map());

export function getGuardMetrics(from: Date, to: Date): Promise<GuardMetrics> {
  const key = `${from.getTime()}:${to.getTime()}`;
  const memo = guardMemo();
  const inFlight = memo.get(key);
  if (inFlight) {
    return inFlight;
  }
  // Stored before awaiting, so concurrent callers in the same request share one
  // query rather than racing to start their own.
  const pending = getGuardMetricsUncached(from, to);
  memo.set(key, pending);
  return pending;
}

const deps: ActualsDeps = { guardMetrics: getGuardMetrics };

export function getSpendActuals(
  from: Date,
  to: Date,
  teamSlug?: string,
): Promise<PostPeriodActuals> {
  return getSpendActualsBase(from, to, teamSlug, deps);
}

export function getRoutingActuals(model: string, from: Date, to: Date): Promise<PostPeriodActuals> {
  return getRoutingActualsBase(model, from, to, deps);
}
