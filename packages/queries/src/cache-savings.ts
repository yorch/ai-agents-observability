import { Prisma } from '@ai-agents-observability/db';
import { priceForModel } from '@ai-agents-observability/schemas';
import { getPrisma } from './db';
import { orgVisibleUserIds } from './org-queries';
import { loadModelPrices, type ModelRates } from './price-source';

export type CacheReadUsage = { agentType: string; cacheReadTokens: number; model: string };

export type CacheSavings = {
  /** Null when nothing that read from a cache is priced: unknown, not $0. */
  savedUsd: number | null;
  /** Models with cache reads but no input or cache-read rate; left out of the total. */
  unpricedModels: string[];
};

/**
 * What cache reads saved against paying each model's own input rate for the same
 * tokens. Per model, because both rates differ by model: dividing total spend by total
 * input tokens instead folds output cost into the "input price" and overstates it.
 */
export function computeCacheSavings(
  usage: CacheReadUsage[],
  pricesByAgent: Map<string, Record<string, ModelRates> | null>,
): CacheSavings {
  let savedUsd: number | null = null;
  const unpriced = new Set<string>();
  for (const row of usage) {
    if (row.cacheReadTokens <= 0) {
      continue;
    }
    const rates = priceForModel(row.model, pricesByAgent.get(row.agentType) ?? {});
    if (rates?.cache_read_per_mtok === undefined) {
      unpriced.add(row.model);
      continue;
    }
    savedUsd =
      (savedUsd ?? 0) +
      (row.cacheReadTokens * (rates.input_per_mtok - rates.cache_read_per_mtok)) / 1_000_000;
  }
  return { savedUsd, unpricedModels: [...unpriced].sort() };
}

export async function getOrgCacheSavings(since: Date): Promise<CacheSavings> {
  const userIds = await orgVisibleUserIds(since);
  if (userIds.length === 0) {
    return { savedUsd: null, unpricedModels: [] };
  }
  const rows = await getPrisma().$queryRaw<
    { agent_type: string; cache_read_tokens: bigint; model: string }[]
  >(Prisma.sql`
    SELECT agent_type::text AS agent_type, model,
           COALESCE(SUM(total_cache_read), 0)::bigint AS cache_read_tokens
    FROM daily_cost_by_model
    WHERE user_id = ANY(${userIds}::uuid[])
      AND day >= date_trunc('day', ${since}::timestamptz)
    GROUP BY agent_type, model
  `);
  const usage = rows.map((r) => ({
    agentType: r.agent_type,
    cacheReadTokens: Number(r.cache_read_tokens),
    model: r.model,
  }));
  const agents = [...new Set(usage.map((u) => u.agentType))];
  // events.agent_type is UPPER_SNAKE_CASE; the price-table keys are lower.
  const prices = await Promise.all(agents.map((a) => loadModelPrices(a.toLowerCase())));
  return computeCacheSavings(usage, new Map(agents.map((a, i) => [a, prices[i] ?? null])));
}
