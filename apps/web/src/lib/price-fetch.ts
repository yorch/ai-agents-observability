import type { ModelRates } from '@ai-agents-observability/queries/price-source';

import { getConfig } from './config';

// Server-only helper: fetch the ingest-served price table for one agent. Mirrors
// the fetch the /admin/price-tables page already does. Returns null when
// INGEST_URL is unset or the request fails, so callers degrade to "unpriced"
// rather than erroring — a missing price table must never take a page down.
// This is web's implementation of `PriceSource`; it is registered with
// `packages/queries` by `queries-config.ts`, which imports this file; keeping it
// apart from `price-client.ts` avoids an import cycle.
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
