import {
  type ModelRates,
  normalizeModelPrices,
} from '@ai-agents-observability/queries/price-source';

import { getConfig } from './config';

export type { ModelRates } from '@ai-agents-observability/queries/price-source';

// Server-only helper: fetch the ingest-served price table for one agent. Mirrors
// the fetch the /admin/price-tables page already does. Returns null when
// INGEST_URL is unset or the request fails, so callers degrade to "unpriced"
// rather than erroring — a missing price table must never take a page down.
// This is web's implementation of `PriceSource`; it is registered with
// `packages/queries` by `queries-config.ts`.
export async function fetchPriceTable(
  agent: string,
): Promise<Record<string, Partial<ModelRates>> | null> {
  const { ingestUrl } = getConfig();
  if (!ingestUrl) {
    return null;
  }
  try {
    const res = await fetch(`${ingestUrl}/v1/price-table?agent=${encodeURIComponent(agent)}`, {
      // Prices change at most daily; a short revalidate keeps this off the hot path.
      next: { revalidate: 3600 },
    });
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as {
      prices?: Record<string, Partial<ModelRates>>;
    };
    return body.prices ?? null;
  } catch {
    return null;
  }
}

/**
 * Full per-model rates for one agent. Tiering ranks on a blend of input and
 * output, so both are kept (see `normalizeModelPrices` for the dropped-row rule).
 */
export async function getModelPrices(
  agent = 'claude_code',
): Promise<Record<string, ModelRates> | null> {
  return normalizeModelPrices(await fetchPriceTable(agent));
}
