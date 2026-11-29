import type { ModelRates, PriceSource } from '@ai-agents-observability/queries/price-source';

/**
 * The PriceSource apps/mcp registers with packages/queries: a cached fetch of the
 * ingest-served price table (the one server-side fetch the threat model allows, to the
 * config-fixed INGEST_URL; no inbound credential is forwarded). Mirrors
 * apps/web/src/lib/price-fetch.ts: a bounded timeout, a short TTL cache, and any failure
 * yields `null` (callers degrade to "unpriced") rather than an error.
 */

type Prices = Record<string, Partial<ModelRates>>;

export type IngestPriceSourceOptions = {
  fetchImpl?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  /** How long a failure is remembered, so a down ingest is not hammered on every call. */
  failureTtlMs?: number;
};

export function createIngestPriceSource(
  ingestUrl: string,
  opts: IngestPriceSourceOptions = {},
): PriceSource {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const now = opts.now ?? Date.now;
  const timeoutMs = opts.timeoutMs ?? 3000;
  const ttlMs = opts.ttlMs ?? 10 * 60_000;
  const failureTtlMs = opts.failureTtlMs ?? 30_000;
  const base = ingestUrl.replace(/\/+$/, '');
  const cache = new Map<string, { at: number; ttl: number; value: Prices | null }>();
  const inflight = new Map<string, Promise<Prices | null>>();

  async function load(agent: string): Promise<Prices | null> {
    try {
      const res = await fetchImpl(`${base}/v1/price-table?agent=${encodeURIComponent(agent)}`, {
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        return null;
      }
      const body = (await res.json()) as { prices?: Prices };
      return body.prices ?? null;
    } catch {
      return null;
    }
  }

  return {
    async getModelPrices(agent) {
      const hit = cache.get(agent);
      if (hit && now() - hit.at < hit.ttl) {
        return hit.value;
      }
      let pending = inflight.get(agent);
      if (!pending) {
        pending = load(agent)
          .then((value) => {
            cache.set(agent, { at: now(), ttl: value ? ttlMs : failureTtlMs, value });
            return value;
          })
          .finally(() => inflight.delete(agent));
        inflight.set(agent, pending);
      }
      return pending;
    },
  };
}
