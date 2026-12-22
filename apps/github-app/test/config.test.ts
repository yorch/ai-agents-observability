import { generateKeyPairSync } from 'node:crypto';
import { decodeProtectedHeader, jwtVerify } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, normalizeHost } from '../src/config';
import { loadAppPrivateKey } from '../src/lib/app-private-key';
import { getAppJwt } from '../src/lib/installation-token';

describe('normalizeHost', () => {
  it('prepends https:// to a bare host (shared .env compatibility)', () => {
    expect(normalizeHost('github.com')).toBe('https://github.com');
    expect(normalizeHost('ghe.acme.internal')).toBe('https://ghe.acme.internal');
  });

  it('leaves a full URL untouched', () => {
    expect(normalizeHost('https://github.com')).toBe('https://github.com');
    expect(normalizeHost('http://ghe.local')).toBe('http://ghe.local');
  });

  it('drops a trailing slash', () => {
    expect(normalizeHost('https://github.com/')).toBe('https://github.com');
    expect(normalizeHost('ghe.local/')).toBe('https://ghe.local');
  });

  it('passes through undefined', () => {
    expect(normalizeHost(undefined)).toBeUndefined();
  });
});

describe('GitHub App private key', () => {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = (type: 'pkcs1' | 'pkcs8') => privateKey.export({ format: 'pem', type }) as string;
  const b64 = (value: string) => Buffer.from(value).toString('base64');

  afterEach(() => vi.unstubAllEnvs());

  function configWithKey(value: string) {
    vi.stubEnv('DATABASE_URL', 'postgresql://x');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_WEBHOOK_SECRET', 's');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', value);
    return loadConfig();
  }

  // PKCS#1 is what GitHub's "Generate a private key" button downloads.
  it.each(['pkcs1', 'pkcs8'] as const)('signs an App JWT with a %s key', async (type) => {
    const config = configWithKey(b64(pem(type)));
    const jwt = await getAppJwt(1, loadAppPrivateKey(config.github_app_private_key_b64));

    expect(decodeProtectedHeader(jwt).alg).toBe('RS256');
    await expect(jwtVerify(jwt, publicKey, { issuer: '1' })).resolves.toBeDefined();
  });

  it('refuses to start with a key that cannot be loaded', () => {
    expect(() => configWithKey('dGVzdA==')).toThrow(/GITHUB_APP_PRIVATE_KEY must be/);
    // The PEM itself, not base64 of it.
    expect(() => configWithKey(pem('pkcs1'))).toThrow(/GITHUB_APP_PRIVATE_KEY must be/);
    const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
    expect(() => configWithKey(b64(ec.export({ format: 'pem', type: 'pkcs8' }) as string))).toThrow(
      /GITHUB_APP_PRIVATE_KEY must be/,
    );
  });
});
