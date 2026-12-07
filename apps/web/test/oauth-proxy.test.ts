import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { buildOAuthCsp } from '../src/lib/security-headers';
import { config, proxy } from '../src/proxy';

const BASE = 'https://app.example.com';

function req(path: string, init: { method?: string; cookie?: boolean } = {}) {
  return new NextRequest(`${BASE}${path}`, {
    headers: init.cookie ? { cookie: 'cc_access=tok' } : {},
    method: init.method ?? 'GET',
  });
}

describe('proxy and the OAuth trees', () => {
  it('the matcher gates the consent and approval pages and their decision routes', () => {
    expect(config.matcher).toEqual(
      expect.arrayContaining(['/oauth/consent/:path*', '/oauth/approve/:path*']),
    );
  });

  it('an unauthenticated GET goes to login keeping the consent URL as next', () => {
    const res = proxy(req('/oauth/consent?request=abc'));
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get('location') ?? '');
    expect(loc.pathname).toBe('/login');
    expect(loc.searchParams.get('next')).toBe('/oauth/consent?request=abc');
  });

  it('carries the security headers on pages, on the login bounce, and on POSTs', () => {
    for (const res of [
      proxy(req('/oauth/consent?request=abc', { cookie: true })),
      proxy(req('/oauth/approve?c=1')),
      proxy(req('/oauth/consent/decision', { method: 'POST' })),
    ]) {
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-frame-options')).toBe('DENY');
      expect(res.headers.get('content-security-policy')).toBe(buildOAuthCsp());
      expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
    }
  });

  it('a POST is never bounced through a method-preserving login redirect', () => {
    const res = proxy(req('/oauth/approve/decision', { method: 'POST' }));
    expect(res.headers.get('location')).toBeNull();
    expect(res.status).toBe(200);
  });

  it('other trees get no OAuth headers', () => {
    const res = proxy(req('/me/settings/connections', { cookie: true }));
    expect(res.headers.get('x-frame-options')).toBeNull();
  });
});
