import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ startAuthorize: vi.fn() }));

vi.mock('@/lib/auth-provider', () => ({
  getProvider: () => ({ startAuthorize: mocks.startAuthorize }),
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));

import { GET } from '../src/app/api/auth/login/route';
import { oauthErrorDetails } from '../src/lib/oauth-errors';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('GET /api/auth/login', () => {
  it('returns to the login page with a message when GitHub sign-in is not set up', async () => {
    mocks.startAuthorize.mockRejectedValue(new Error('GITHUB_OAUTH_CLIENT_ID is required'));
    const res = await GET(new Request('https://obs.example.com/api/auth/login?next=%2Fme%2Fprs'));
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get('location') ?? '', 'https://obs.example.com');
    expect(location.pathname).toBe('/login');
    expect(location.searchParams.get('next')).toBe('/me/prs');
    expect(location.href).not.toContain('CLIENT_ID');
    const code = location.searchParams.get('auth_error') ?? undefined;
    expect(code).toBe('not_configured');
    const id = location.searchParams.get('request_id') ?? undefined;
    expect(JSON.stringify(oauthErrorDetails(code, id))).toContain('not set up correctly');
  });
});
