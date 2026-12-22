/**
 * Input and output rates per Mtok — what tiering and savings math both need — plus the
 * cache-read rate when the table has one.
 */
export type ModelRates = {
  cache_read_per_mtok?: number;
  input_per_mtok: number;
  output_per_mtok: number;
};

/**
 * The host app supplies the price table (web: `fetch` with Next's revalidate;
 * mcp: a cached fetch to ingest). This package never fetches on its own.
 * `null` means "no table available", and callers degrade to "unpriced".
 */
export interface PriceSource {
  getModelPrices(agent: string): Promise<Record<string, Partial<ModelRates>> | null>;
}

let source: PriceSource | undefined;

/** Idempotent for the same instance; the last registration wins otherwise. */
export function setPriceSource(s: PriceSource): void {
  source = s;
}

/**
 * Drops rows missing either rate rather than defaulting them: a zero rate would
 * rank as the cheapest model available and pull every recommendation toward it.
 */
export function normalizeModelPrices(
  prices: Record<string, Partial<ModelRates>> | null,
): Record<string, ModelRates> | null {
  if (!prices) {
    return null;
  }
  const out: Record<string, ModelRates> = {};
  for (const [model, price] of Object.entries(prices)) {
    if (typeof price?.input_per_mtok === 'number' && typeof price?.output_per_mtok === 'number') {
      out[model] = {
        input_per_mtok: price.input_per_mtok,
        output_per_mtok: price.output_per_mtok,
        ...(typeof price.cache_read_per_mtok === 'number'
          ? { cache_read_per_mtok: price.cache_read_per_mtok }
          : {}),
      };
    }
  }
  return out;
}

/**
 * Full per-model rates for one agent via the registered source. Returns `null`
 * when no source is registered, so an unconfigured host degrades to unpriced.
 */
export async function loadModelPrices(
  agent = 'claude_code',
): Promise<Record<string, ModelRates> | null> {
  if (!source) {
    return null;
  }
  return normalizeModelPrices(await source.getModelPrices(agent));
}
