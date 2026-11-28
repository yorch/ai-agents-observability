import { loadModelPrices } from '@ai-agents-observability/queries/price-source';

// Importing queries-config registers the PriceSource that `loadModelPrices` reads.
import './queries-config';

export type { ModelRates } from '@ai-agents-observability/queries/price-source';

/**
 * Full per-model rates for one agent, via the registered PriceSource. Tiering
 * ranks on a blend of input and output, so both are kept (see
 * `normalizeModelPrices` for the dropped-row rule).
 */
export const getModelPrices = loadModelPrices;
