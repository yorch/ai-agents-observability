import { setPriceSource } from '@ai-agents-observability/queries/price-source';

import { fetchPriceTable } from './price-client';

// Registers web's PriceSource with `packages/queries`. Nothing imports this yet:
// the first consumer of `loadModelPrices` is the model-policy move (M05), whose
// web shim must import this module for the registration to run first.
setPriceSource({ getModelPrices: fetchPriceTable });
