import { afterEach, describe, expect, it, vi } from 'vitest';

import { GitHubProvider } from '../src/github-provider';

describe('GitHub login with a bare GITHUB_HOST', () => {
  afterEach(() => vi.unstubAllEnvs());

  it('builds a valid authorize URL', async () => {
    vi.stubEnv('GITHUB_HOST', 'github.com');
    const provider = new GitHubProvider({ clientId: 'id', clientSecret: 'secret' });
    const { url } = await provider.startAuthorize('https://app.example.com/api/auth/callback');
    expect(new URL(url).origin).toBe('https://github.com');
  });
});
