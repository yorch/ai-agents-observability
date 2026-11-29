import { describe, expect, it, vi } from 'vitest';

import { createIngestPriceSource } from '../src/lib/price-source';

const ok = (prices: unknown) =>
  new Response(JSON.stringify({ prices }), { headers: { 'content-type': 'application/json' } });

describe('createIngestPriceSource', () => {
  it('fetches the agent table from INGEST_URL and caches it for the TTL', async () => {
    let t = 0;
    const fetchImpl = vi.fn(async (_url: string) =>
      ok({ m: { input_per_mtok: 1, output_per_mtok: 2 } }),
    );
    const src = createIngestPriceSource('http://ingest:4000/', {
      fetchImpl: fetchImpl as never,
      now: () => t,
      ttlMs: 1000,
    });
    expect(await src.getModelPrices('codex')).toEqual({
      m: { input_per_mtok: 1, output_per_mtok: 2 },
    });
    await src.getModelPrices('codex');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('http://ingest:4000/v1/price-table?agent=codex');
    t = 2000;
    await src.getModelPrices('codex');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('returns null (never throws) on a bad status, a network error or a timeout', async () => {
    const bad = createIngestPriceSource('http://i', {
      fetchImpl: (async () => new Response('x', { status: 500 })) as never,
    });
    expect(await bad.getModelPrices('a')).toBeNull();
    const boom = createIngestPriceSource('http://i', {
      fetchImpl: (async () => {
        throw new Error('down');
      }) as never,
    });
    expect(await boom.getModelPrices('a')).toBeNull();
    const slow = createIngestPriceSource('http://i', {
      fetchImpl: ((_u: string, init: RequestInit) =>
        new Promise((_r, reject) => {
          init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
        })) as never,
      timeoutMs: 20,
    });
    expect(await slow.getModelPrices('a')).toBeNull();
  });

  it('remembers a failure briefly, then retries', async () => {
    let t = 0;
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('down'))
      .mockResolvedValue(ok({ m: { input_per_mtok: 1, output_per_mtok: 1 } }));
    const src = createIngestPriceSource('http://i', {
      failureTtlMs: 100,
      fetchImpl: fetchImpl as never,
      now: () => t,
    });
    expect(await src.getModelPrices('a')).toBeNull();
    expect(await src.getModelPrices('a')).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    t = 200;
    expect(await src.getModelPrices('a')).not.toBeNull();
  });
});
