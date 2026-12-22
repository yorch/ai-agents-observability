import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config';

// The normalisation rules themselves are tested in packages/github.
describe('loadConfig GITHUB_HOST', () => {
  afterEach(() => vi.unstubAllEnvs());

  function hostFor(value: string | undefined): string {
    vi.stubEnv('DATABASE_URL', 'postgresql://localhost/x');
    vi.stubEnv('GITHUB_APP_ID', '1');
    vi.stubEnv('GITHUB_APP_PRIVATE_KEY', 'a2V5');
    vi.stubEnv('GITHUB_APP_WEBHOOK_SECRET', 'secret');
    vi.stubEnv('GITHUB_HOST', value);
    return loadConfig().github_host;
  }

  it('accepts a bare host (shared env file compatibility)', () => {
    expect(hostFor('github.com')).toBe('https://github.com');
    expect(hostFor('ghe.acme.internal')).toBe('https://ghe.acme.internal');
  });

  it('keeps a full URL', () => {
    expect(hostFor('http://ghe.local')).toBe('http://ghe.local');
  });

  it('defaults to github.com', () => {
    expect(hostFor(undefined)).toBe('https://github.com');
  });
});
