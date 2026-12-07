import { describe, expect, it, vi } from 'vitest';

// The warning throttle is module-level (one per process), so each case loads a fresh
// module graph and its own harness.
async function freshHarness(trustedProxyCount: number) {
  vi.resetModules();
  const { makeHarness } = await import('./harness');
  return makeHarness({ config: { trusted_proxy_count: trustedProxyCount } });
}

const registerInit = {
  body: JSON.stringify({ redirect_uris: ['https://app.example.com/callback'] }),
  headers: { 'content-type': 'application/json' },
  method: 'POST',
};

describe('proxy-count warning is wired into the OAuth routes', () => {
  it('warns (without addresses) when X-Forwarded-For is shorter than TRUSTED_PROXY_COUNT', async () => {
    const h = await freshHarness(2);
    const warn = vi.spyOn(h.deps.logger, 'warn');
    // The harness sends one X-Forwarded-For entry; two proxies are configured.
    const res = await h.req('/oauth/register', { ...registerInit, ip: '203.0.113.7' });
    expect(res.status).toBe(201); // behaviour unchanged
    expect(warn).toHaveBeenCalledTimes(1);
    const [obj] = warn.mock.calls[0] as [Record<string, unknown>, string];
    expect(obj).toEqual({ condition: 'xff_shorter_than_proxy_count', trusted_proxy_count: 2 });
    expect(JSON.stringify(warn.mock.calls)).not.toContain('203.0.113.7');
  });

  it('warns when a header is present although the count is zero', async () => {
    const h = await freshHarness(0);
    const warn = vi.spyOn(h.deps.logger, 'warn');
    await h.req('/oauth/register', registerInit);
    await h.req('/oauth/register', registerInit);
    expect(warn).toHaveBeenCalledTimes(1); // throttled to once a minute
    expect((warn.mock.calls[0] as [Record<string, unknown>])[0]).toEqual({
      condition: 'xff_present_with_zero_proxies',
      trusted_proxy_count: 0,
    });
  });

  it('stays silent when the header matches the configured count', async () => {
    const h = await freshHarness(1);
    const warn = vi.spyOn(h.deps.logger, 'warn');
    await h.req('/oauth/register', registerInit);
    expect(warn).not.toHaveBeenCalled();
  });
});
