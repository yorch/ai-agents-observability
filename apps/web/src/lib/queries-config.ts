import { configureQueries } from '@ai-agents-observability/queries/db';
import { setPriceSource } from '@ai-agents-observability/queries/price-source';

import { requireEnv } from './env';
import { fetchPriceTable } from './price-fetch';

// Registers web's host configuration with `packages/queries`. Imported by
// `prisma.ts` and by every web shim of a moved module that touches the database
// or prices. Nothing here reads the environment at import time: the database URL
// is a provider resolved on first use, so route modules still import without
// DATABASE_URL set at build time.
configureQueries({ databaseUrl: () => requireEnv('DATABASE_URL') });
setPriceSource({ getModelPrices: fetchPriceTable });
