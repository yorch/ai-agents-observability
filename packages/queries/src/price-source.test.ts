import { describe, expect, it } from 'vitest';

import { loadModelPrices, normalizeModelPrices, setPriceSource } from './price-source';

describe('normalizeModelPrices', () => {
  it('drops rows missing either rate instead of defaulting them to zero', () => {
    expect(
      normalizeModelPrices({
        a: { input_per_mtok: 1, output_per_mtok: 2 },
        b: { input_per_mtok: 1 },
        c: { output_per_mtok: 2 },
      }),
    ).toEqual({ a: { input_per_mtok: 1, output_per_mtok: 2 } });
  });

  it('passes null through', () => {
    expect(normalizeModelPrices(null)).toBeNull();
  });
});

describe('loadModelPrices', () => {
  it('normalizes what the registered source returns', async () => {
    setPriceSource({
      getModelPrices: async (agent) =>
        agent === 'claude_code' ? { m: { input_per_mtok: 3, output_per_mtok: 15 } } : null,
    });
    await expect(loadModelPrices('claude_code')).resolves.toEqual({
      m: { input_per_mtok: 3, output_per_mtok: 15 },
    });
  });
});
