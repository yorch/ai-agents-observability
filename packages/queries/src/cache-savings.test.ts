import { describe, expect, it } from 'vitest';

import { computeCacheSavings } from './cache-savings';

const M = 1_000_000;
const prices = new Map([
  [
    'CLAUDE_CODE',
    {
      cheap: { cache_read_per_mtok: 0.1, input_per_mtok: 1, output_per_mtok: 5 },
      dear: { cache_read_per_mtok: 1.5, input_per_mtok: 15, output_per_mtok: 75 },
      'no-cache-rate': { input_per_mtok: 1, output_per_mtok: 5 },
    },
  ],
]);
const row = (model: string, tokens = M, agentType = 'CLAUDE_CODE') => ({
  agentType,
  cacheReadTokens: tokens,
  model,
});

describe('computeCacheSavings', () => {
  it("prices each model's cache reads at that model's own input rate", () => {
    const { savedUsd } = computeCacheSavings([row('cheap'), row('dear')], prices);
    expect(savedUsd).toBeCloseTo(0.9 + 13.5);
  });

  it('finds a provider-prefixed model under its bare name', () => {
    expect(computeCacheSavings([row('anthropic/cheap')], prices).savedUsd).toBeCloseTo(0.9);
  });

  it('names what it could not price instead of counting it as nothing saved', () => {
    expect(
      computeCacheSavings([row('mystery'), row('no-cache-rate'), row('dear', M, 'CODEX')], prices),
    ).toEqual({ savedUsd: null, unpricedModels: ['dear', 'mystery', 'no-cache-rate'] });
  });

  it('ignores a model that never read from a cache', () => {
    expect(computeCacheSavings([row('mystery', 0)], prices)).toEqual({
      savedUsd: null,
      unpricedModels: [],
    });
  });
});
