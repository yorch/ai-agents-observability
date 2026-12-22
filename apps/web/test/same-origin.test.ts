import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  config: { appBaseUrl: 'https://obs.example.com' } as { appBaseUrl?: string },
  warn: vi.fn(),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => mocks.config }));
vi.mock('@/lib/logger', () => ({ logger: { warn: mocks.warn } }));

import { isSameOriginRequest, refuseCrossSite } from '../src/lib/same-origin';

const check = (headers: Record<string, string>) => isSameOriginRequest(new Headers(headers));

describe('isSameOriginRequest', () => {
  it.each([
    [{ 'sec-fetch-site': 'same-origin' }],
    [{ host: '10.0.0.5:3000', origin: 'http://10.0.0.5:3000' }],
    [{ host: 'web:3000', origin: 'https://obs.example.com' }],
    [{ host: 'web:3000', origin: 'https://other.dev', 'x-forwarded-host': 'other.dev' }],
  ])('accepts %j', (headers) => {
    expect(check(headers)).toBe(true);
  });

  it.each([
    [{}],
    [{ 'sec-fetch-site': 'same-site' }],
    [{ 'sec-fetch-site': 'cross-site' }],
    [{ 'sec-fetch-site': 'none' }],
    [{ host: 'obs.example.com', origin: 'https://evil.example.com' }],
    [{ host: 'obs.example.com', origin: 'null' }],
    // Fetch metadata wins over a matching Origin.
    [{ host: 'a.dev', origin: 'https://a.dev', 'sec-fetch-site': 'cross-site' }],
  ])('refuses %j', (headers) => {
    expect(check(headers as Record<string, string>)).toBe(false);
  });
});

describe('refuseCrossSite', () => {
  // Plain headers object: `Request` drops `Host` and `Origin`.
  const refuse = (headers: Record<string, string>) =>
    refuseCrossSite({ headers: new Headers(headers) } as Request);
  // Plain HTTP behind a proxy that rewrites Host: no fetch metadata, and no header names the origin.
  const proxied = { host: 'web:3000', origin: 'http://obs.lan' };

  beforeEach(() => {
    mocks.warn.mockReset();
    mocks.config = {};
  });

  it('names APP_BASE_URL in the log when the origin matches no host this app knows', () => {
    expect(refuse(proxied)?.status).toBe(403);
    expect(mocks.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        hint: expect.stringContaining(
          'If http://obs.lan is where users open this app, set APP_BASE',
        ),
        origin: 'http://obs.lan',
      }),
      'auth.origin_mismatch',
    );
  });

  it('accepts the same request once APP_BASE_URL is set', () => {
    mocks.config = { appBaseUrl: 'http://obs.lan' };
    expect(refuse(proxied)).toBeNull();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  it('gives no such hint for a request the browser itself calls cross-site', () => {
    expect(refuse({ ...proxied, 'sec-fetch-site': 'cross-site' })?.status).toBe(403);
    expect(mocks.warn).not.toHaveBeenCalled();
  });
});
