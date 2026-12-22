import { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';

import nextConfig from '../next.config';
import { OAUTH_SECURITY_HEADERS, proxy } from '../src/proxy';

// Next resolves response headers in this order (node_modules/next/dist/server/lib/
// router-utils/resolve-routes.js): the `headers()` entries of next.config first
// (`fsChecker.headers`), THEN the proxy/middleware response, whose headers overwrite
// same-named ones (res.setHeader is case-insensitive, so the later write wins). This
// test applies that order and asserts the effective header set the browser sees.

type Kv = { key: string; value: string };

async function configHeaders(): Promise<Kv[]> {
  const entries = (await nextConfig.headers?.()) ?? [];
  // The only entry today is source '/(.*)'; fail loudly if a narrower rule appears,
  // because this simulation would then have to match paths.
  for (const e of entries) {
    expect(e.source).toBe('/(.*)');
  }
  return entries.flatMap((e) => e.headers);
}

function effective(fromConfig: Kv[], res: Response): Map<string, string> {
  const out = new Map<string, string>();
  for (const { key, value } of fromConfig) {
    out.set(key.toLowerCase(), value);
  }
  res.headers.forEach((value, key) => {
    if (!key.startsWith('x-middleware-')) {
      out.set(key.toLowerCase(), value);
    }
  });
  return out;
}

const isCsp = (h: Kv) => h.key.toLowerCase() === 'content-security-policy';

function parseCsp(csp: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const part of csp.split(';')) {
    const [name, ...sources] = part.trim().split(/\s+/);
    if (name) {
      out.set(name, sources.sort());
    }
  }
  return out;
}

const BASE = 'https://app.example.com';
const get = (path: string, cookie = true) =>
  new NextRequest(`${BASE}${path}`, { headers: cookie ? { cookie: 'cc_access=tok' } : {} });
const post = (path: string) => new NextRequest(`${BASE}${path}`, { method: 'POST' });

describe('effective response headers on the OAuth consent and approval routes', () => {
  const cases: [string, () => Response][] = [
    ['consent page', () => proxy(get('/oauth/consent?request=abc'))],
    ['consent page, login bounce', () => proxy(get('/oauth/consent?request=abc', false))],
    ['approve page', () => proxy(get('/oauth/approve?c=1'))],
    ['consent decision POST', () => proxy(post('/oauth/consent/decision'))],
    ['approve decision POST', () => proxy(post('/oauth/approve/decision'))],
  ];

  it.each(cases)(
    '%s: frame-ancestors none, no-store and DENY survive the global config',
    async (_name, make) => {
      const eff = effective(await configHeaders(), make());
      // The FULL global policy survives (parsed directive sets, not substrings),
      // with frame-ancestors 'none' and no form-action.
      const global = parseCsp((await configHeaders()).find(isCsp)?.value ?? '');
      expect(global.delete('form-action')).toBe(true);
      const onRoute = parseCsp(eff.get('content-security-policy') ?? '');
      expect(global.get('default-src')).toEqual(["'self'"]);
      expect(global.get('script-src')).toContain("'self'");
      for (const [directive, sources] of global) {
        expect(onRoute.get(directive), directive).toEqual(sources);
      }
      expect([...onRoute.keys()].sort()).toEqual([...global.keys()].sort());
      expect(onRoute.get('frame-ancestors')).toEqual(["'none'"]);
      expect(onRoute.has('form-action')).toBe(false);
      expect(eff.get('x-frame-options')).toBe('DENY');
      expect(eff.get('cache-control')).toBe('no-store');
      expect(eff.get('pragma')).toBe('no-cache');
      expect(eff.get('referrer-policy')).toBe('same-origin');
      expect(eff.get('x-content-type-options')).toBe('nosniff');
      // Baseline headers the proxy does not set still apply.
      expect(eff.get('strict-transport-security')).toContain('max-age=');
      expect(eff.get('permissions-policy')).toContain('camera=()');
    },
  );

  it('the global config alone already denies framing and limits where forms submit', async () => {
    const eff = effective(await configHeaders(), new Response(null));
    expect(eff.get('x-frame-options')).toBe('DENY');
    expect(eff.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(eff.get('content-security-policy')).toContain("form-action 'self'");
  });

  it('names the headers that rely on the proxy overriding the global config', async () => {
    const cfg = new Map((await configHeaders()).map((h) => [h.key.toLowerCase(), h.value]));
    const overridden = Object.entries(OAUTH_SECURITY_HEADERS)
      .filter(([k, v]) => cfg.has(k.toLowerCase()) && cfg.get(k.toLowerCase()) !== v)
      .map(([k]) => k.toLowerCase())
      .sort();
    expect(overridden).toEqual(['content-security-policy', 'referrer-policy']);
  });
});
