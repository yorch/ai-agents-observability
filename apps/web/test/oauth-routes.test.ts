import { beforeEach, describe, expect, it, vi } from 'vitest';

const REQ_ID = 'B'.repeat(43);
const CONF_ID = '917ae065-bc20-4c85-8fe1-028bcb440839';
const APP = 'https://app.example.com';

const mocks = vi.hoisted(() => ({
  appBaseUrl: { value: undefined as string | undefined },
  approveAuthorizationRequest: vi.fn(),
  approveConfirmation: vi.fn(),
  currentUser: vi.fn(),
  denyAuthorizationRequest: vi.fn(),
  denyConfirmation: vi.fn(),
  getConfirmationForApproval: vi.fn(),
  getPendingRequest: vi.fn(),
  loadGrantableScopes: vi.fn(),
  proxyCount: { value: undefined as number | undefined },
}));

vi.mock('@ai-agents-observability/oauth', async () => {
  const actual = await vi.importActual<typeof import('@ai-agents-observability/oauth')>(
    '@ai-agents-observability/oauth',
  );
  return {
    ...actual,
    approveAuthorizationRequest: mocks.approveAuthorizationRequest,
    approveConfirmation: mocks.approveConfirmation,
    denyAuthorizationRequest: mocks.denyAuthorizationRequest,
    getConfirmationForApproval: mocks.getConfirmationForApproval,
    getPendingRequest: mocks.getPendingRequest,
  };
});
vi.mock('@/lib/auth', () => ({ currentUser: mocks.currentUser }));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    appBaseUrl: mocks.appBaseUrl.value,
    isProduction: true,
    mcpPublicUrl: 'https://mcp.example.com',
    trustedProxyCount: mocks.proxyCount.value,
  }),
}));
vi.mock('@/lib/oauth-origin', async () => await import('../src/lib/oauth-origin'));
vi.mock('@/lib/prisma', () => ({ getPrisma: () => ({}) }));
vi.mock('@/lib/oauth-consent', async () => {
  const actual = await vi.importActual<typeof import('../src/lib/oauth-consent')>(
    '../src/lib/oauth-consent',
  );
  return {
    ...actual,
    denyConfirmation: mocks.denyConfirmation,
    loadGrantableScopes: mocks.loadGrantableScopes,
  };
});

import { OAuthError } from '@ai-agents-observability/oauth';
import { NextRequest } from 'next/server';

import { POST as approvePost } from '../src/app/oauth/approve/decision/route';
import { POST as consentPost } from '../src/app/oauth/consent/decision/route';
import { buildOAuthCsp } from '../src/lib/security-headers';
import { proxy } from '../src/proxy';

function post(
  path: string,
  fields: Record<string, string | string[]>,
  headers: Record<string, string> = { origin: APP },
): Request {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) {
    for (const x of Array.isArray(v) ? v : [v]) {
      body.append(k, x);
    }
  }
  return new Request(`${APP}${path}`, {
    body,
    headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
    method: 'POST',
  });
}

function pendingFor(
  redirectUri: string,
  scopes: string[] = ['me:read', 'me:privacy', 'admin:read'],
) {
  return {
    clientId: 'c1',
    clientName: 'Client',
    consentNonce: 'NONCE',
    expiresAt: new Date(Date.now() + 60_000),
    id: REQ_ID,
    redirectUri,
    resource: 'https://mcp.example.com/mcp',
    scopes,
    state: 's',
  };
}

const consentFields = (over: Record<string, string | string[]> = {}) => ({
  consent_nonce: 'NONCE',
  decision: 'approve',
  request: REQ_ID,
  scope: ['me:read'],
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.appBaseUrl.value = APP;
  mocks.proxyCount.value = undefined;
  mocks.currentUser.mockResolvedValue({ id: 'u1', orgRole: 'MEMBER' });
  mocks.loadGrantableScopes.mockResolvedValue(['me:read', 'me:write', 'me:privacy']);
  mocks.getPendingRequest.mockResolvedValue(pendingFor('https://client.example/cb'));
  mocks.approveAuthorizationRequest.mockResolvedValue({
    code: 'CODE',
    redirectUrl: 'https://client.example/cb?code=CODE&state=s&iss=https%3A%2F%2Fmcp.example.com',
  });
  mocks.denyAuthorizationRequest.mockResolvedValue({
    redirectUrl: 'https://client.example/cb?error=access_denied&state=s',
  });
  mocks.approveConfirmation.mockResolvedValue(undefined);
  mocks.denyConfirmation.mockResolvedValue(true);
  mocks.getConfirmationForApproval.mockResolvedValue({
    summary: { diff: [{ after: 1, before: 0, field: 'f' }], targets: [], will_change: 'Change it' },
  });
});

/**
 * The `Origin` a browser puts on a same-origin form POST, given the referrer policy of the
 * page holding the form (Fetch, "append a request `Origin` header").
 */
function browserOrigin(policy: string | null, pageOrigin: string): string {
  return policy === 'no-referrer' ? 'null' : pageOrigin;
}

describe.each([
  ['consent', '/oauth/consent', consentPost, () => mocks.approveAuthorizationRequest],
  ['approve', '/oauth/approve', approvePost, () => mocks.approveConfirmation],
] as const)('a real form submit from the %s page', (_n, path, handler, applied) => {
  const fields = {
    ...consentFields(),
    approval_nonce: 'NONCE',
    c: CONF_ID,
    confirmation: CONF_ID,
  };

  it.each([['https://app.example.com'], ['http://localhost:3000'], ['http://127.0.0.1:3000']])(
    'is accepted at %s with the Origin the page policy makes the browser send',
    async (app) => {
      mocks.appBaseUrl.value = app;
      const page = proxy(
        new NextRequest(`${app}${path}?request=x`, { headers: { cookie: 'cc_access=t' } }),
      );
      const origin = browserOrigin(page.headers.get('referrer-policy'), app);
      const res = await handler(
        post(`${path}/decision`, fields, { origin, 'sec-fetch-site': 'same-origin' }),
      );
      expect(res.status).toBe(303);
      expect(applied()).toHaveBeenCalledTimes(1);
    },
  );

  it.each([['http://app.example.com'], [undefined]])(
    'answers with what to fix, not a 500, when APP_BASE_URL is %s',
    async (app) => {
      mocks.appBaseUrl.value = app;
      const res = await handler(post(`${path}/decision`, fields));
      expect(res.status).toBe(503);
      expect(await res.text()).toContain('APP_BASE_URL');
      expect(applied()).not.toHaveBeenCalled();
    },
  );
});

describe('POST /oauth/consent/decision', () => {
  it('approves and answers 303 to the client redirect with no-store, frame-deny headers', async () => {
    const res = await consentPost(post('/oauth/consent/decision', consentFields()));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      'https://client.example/cb?code=CODE&state=s&iss=https%3A%2F%2Fmcp.example.com',
    );
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(res.headers.get('content-security-policy')).toBe(buildOAuthCsp());
    expect(res.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(res.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(res.headers.get('content-security-policy')).not.toContain('form-action');
    expect(res.headers.get('referrer-policy')).toBe('same-origin');
    expect(mocks.approveAuthorizationRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        consentNonce: 'NONCE',
        grantedScopes: ['me:read'],
        issuer: 'https://mcp.example.com',
        requestId: REQ_ID,
        userId: 'u1',
      }),
    );
  });

  it.each([
    ['https', 'https://client.example/cb'],
    ['loopback v4', 'http://127.0.0.1:4455/cb'],
    ['loopback v6', 'http://[::1]:4455/cb'],
    ['localhost', 'http://localhost:4455/cb'],
    ['custom scheme', 'cursor://anysphere.cursor-mcp/oauth/callback'],
  ])('redirects to a %s client', async (_n, uri) => {
    mocks.getPendingRequest.mockResolvedValue(pendingFor(uri));
    mocks.approveAuthorizationRequest.mockResolvedValue({
      code: 'CODE',
      redirectUrl: `${uri}?code=CODE&state=s`,
    });
    const res = await consentPost(post('/oauth/consent/decision', consentFields()));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`${uri}?code=CODE&state=s`);
  });

  describe('CSRF', () => {
    it.each([
      ['no Origin', {}],
      ['Origin: null', { origin: 'null' }],
      ['foreign Origin', { origin: 'https://evil.example' }],
      ['cross-site fetch metadata', { origin: APP, 'sec-fetch-site': 'cross-site' }],
    ])('refuses %s without touching the request', async (_n, headers) => {
      const res = await consentPost(post('/oauth/consent/decision', consentFields(), headers));
      expect(res.status).toBe(403);
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
      expect(mocks.denyAuthorizationRequest).not.toHaveBeenCalled();
      expect(mocks.getPendingRequest).not.toHaveBeenCalled();
    });

    it('the request id alone is not enough: a missing nonce is refused', async () => {
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ consent_nonce: '' })),
      );
      expect(res.status).toBe(303);
      expect(res.headers.get('location')).toBe(
        `/oauth/consent?request=${REQ_ID}&error=invalid_request`,
      );
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
    });

    it('a wrong nonce is rejected by packages/oauth and never reaches the client', async () => {
      mocks.approveAuthorizationRequest.mockRejectedValue(
        new OAuthError('invalid_request', 'consent nonce mismatch'),
      );
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ consent_nonce: 'guess' })),
      );
      expect(res.headers.get('location')).toBe(
        `/oauth/consent?request=${REQ_ID}&error=invalid_request`,
      );
    });
  });

  it('unauthenticated: back through login with a sanitisable same-app next', async () => {
    mocks.currentUser.mockResolvedValue(null);
    const res = await consentPost(post('/oauth/consent/decision', consentFields()));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(
      `/login?next=${encodeURIComponent(`/oauth/consent?request=${REQ_ID}`)}`,
    );
    expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
  });

  describe('scope subset checks', () => {
    it('refuses a requested scope the live role cannot use (admin:read for a member)', async () => {
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ scope: ['me:read', 'admin:read'] })),
      );
      expect(res.headers.get('location')).toBe(
        `/oauth/consent?request=${REQ_ID}&error=invalid_scope`,
      );
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
    });

    it('refuses a scope that was never requested even if the role allows it', async () => {
      mocks.loadGrantableScopes.mockResolvedValue(['me:read', 'me:write', 'me:privacy']);
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ scope: ['me:write'] })),
      );
      expect(res.headers.get('location')).toContain('error=invalid_scope');
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
    });

    it('refuses an unknown scope and an empty selection', async () => {
      const bad = await consentPost(
        post('/oauth/consent/decision', consentFields({ scope: ['root'] })),
      );
      expect(bad.headers.get('location')).toContain('error=invalid_scope');
      const empty = await consentPost(
        post('/oauth/consent/decision', consentFields({ scope: [] })),
      );
      expect(empty.headers.get('location')).toContain('error=no_scope');
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
    });

    it('a tier-2 scope is granted only when explicitly ticked', async () => {
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ scope: ['me:read', 'me:privacy'] })),
      );
      expect(res.status).toBe(303);
      expect(mocks.approveAuthorizationRequest).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ grantedScopes: ['me:read', 'me:privacy'] }),
      );
    });
  });

  describe('open redirect', () => {
    it('never redirects anywhere but the registered client, even if the library returned another URL', async () => {
      mocks.approveAuthorizationRequest.mockResolvedValue({
        code: 'CODE',
        redirectUrl: 'https://evil.example/steal?code=CODE',
      });
      const res = await consentPost(post('/oauth/consent/decision', consentFields()));
      expect(res.headers.get('location')).toBe(
        `/oauth/consent?request=${REQ_ID}&error=invalid_request`,
      );
    });

    it('ignores any client-supplied redirect or next field', async () => {
      const res = await consentPost(
        post(
          '/oauth/consent/decision',
          consentFields({ next: 'https://evil.example', redirect_uri: 'https://evil.example/cb' }),
        ),
      );
      expect(res.headers.get('location')).toMatch(/^https:\/\/client\.example\/cb\?/);
    });

    it('a malformed request id is a 400, not a redirect', async () => {
      const res = await consentPost(
        post('/oauth/consent/decision', consentFields({ request: '/\\evil.example' })),
      );
      expect(res.status).toBe(400);
      expect(res.headers.get('location')).toBeNull();
    });
  });

  describe('expired or already used', () => {
    it('no pending request (expired, completed, disabled client): back to the page, no approval', async () => {
      mocks.getPendingRequest.mockResolvedValue(null);
      const res = await consentPost(post('/oauth/consent/decision', consentFields()));
      expect(res.headers.get('location')).toBe(
        `/oauth/consent?request=${REQ_ID}&error=invalid_request`,
      );
      expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
    });

    it('a second submit loses the single-use claim', async () => {
      mocks.approveAuthorizationRequest
        .mockResolvedValueOnce({
          code: 'CODE',
          redirectUrl: 'https://client.example/cb?code=CODE&state=s',
        })
        .mockRejectedValueOnce(
          new OAuthError('invalid_request', 'authorization request expired or already completed'),
        );
      const first = await consentPost(post('/oauth/consent/decision', consentFields()));
      const second = await consentPost(post('/oauth/consent/decision', consentFields()));
      expect(first.headers.get('location')).toContain('code=CODE');
      expect(second.headers.get('location')).toContain('error=invalid_request');
      expect(second.headers.get('location')).not.toContain('code=');
    });

    it('an inactive user maps to not_active', async () => {
      mocks.approveAuthorizationRequest.mockRejectedValue(
        new OAuthError('access_denied', 'user is not active'),
      );
      const res = await consentPost(post('/oauth/consent/decision', consentFields()));
      expect(res.headers.get('location')).toContain('error=not_active');
    });
  });

  it('deny redirects with access_denied and does not need scopes', async () => {
    const res = await consentPost(
      post('/oauth/consent/decision', consentFields({ decision: 'deny', scope: [] })),
    );
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('error=access_denied');
    expect(mocks.denyAuthorizationRequest).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ consentNonce: 'NONCE', requestId: REQ_ID }),
    );
    expect(mocks.approveAuthorizationRequest).not.toHaveBeenCalled();
  });

  it('an unknown decision value is a 400', async () => {
    const res = await consentPost(
      post('/oauth/consent/decision', consentFields({ decision: 'maybe' })),
    );
    expect(res.status).toBe(400);
  });
});

describe('POST /oauth/approve/decision', () => {
  const fields = (over: Record<string, string> = {}) => ({
    approval_nonce: 'ANONCE',
    c: CONF_ID,
    decision: 'approve',
    ...over,
  });

  it('approves for the session user and redirects only to the approval page', async () => {
    const res = await approvePost(post('/oauth/approve/decision', fields()));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toBe(`/oauth/approve?c=${CONF_ID}`);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect(mocks.approveConfirmation).toHaveBeenCalledWith(expect.anything(), {
      approvalNonce: 'ANONCE',
      id: CONF_ID,
      ip: null,
      userAgent: null,
      userId: 'u1',
    });
  });

  it('refuses to approve a change the page could not show in full; deny still works', async () => {
    mocks.getConfirmationForApproval.mockResolvedValue({
      summary: {
        diff: [{ after: 'x'.repeat(5000), before: null, field: 'f' }],
        targets: [],
        will_change: 'Change it',
      },
    });
    const res = await approvePost(post('/oauth/approve/decision', fields()));
    expect(res.headers.get('location')).toBe(`/oauth/approve?c=${CONF_ID}&error=incomplete`);
    expect(mocks.approveConfirmation).not.toHaveBeenCalled();
    const deny = await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' })));
    expect(deny.headers.get('location')).toBe(`/oauth/approve?c=${CONF_ID}`);
    expect(mocks.denyConfirmation).toHaveBeenCalled();
  });

  it('records NO ip on approve and deny when TRUSTED_PROXY_COUNT is unset (X-Real-IP and XFF are client-chosen)', async () => {
    const headers = {
      origin: APP,
      'user-agent': 'Mozilla/5.0 test',
      'x-forwarded-for': '6.6.6.6',
      'x-real-ip': '203.0.113.9',
    };
    await approvePost(post('/oauth/approve/decision', fields(), headers));
    expect(mocks.approveConfirmation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: null, userAgent: 'Mozilla/5.0 test' }),
    );
    await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' }), headers));
    expect(mocks.denyConfirmation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: null, userAgent: 'Mozilla/5.0 test' }),
    );
  });

  it('records the Nth-from-right X-Forwarded-For entry, not the client-written one (review example)', async () => {
    mocks.proxyCount.value = 1;
    const headers = {
      origin: APP,
      'x-forwarded-for': '6.6.6.6, 1.2.3.4',
      'x-real-ip': '9.9.9.9',
    };
    await approvePost(post('/oauth/approve/decision', fields(), headers));
    expect(mocks.approveConfirmation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: '1.2.3.4' }),
    );
    await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' }), headers));
    expect(mocks.denyConfirmation).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ip: '1.2.3.4' }),
    );
  });

  it.each([
    ['no Origin', {}],
    ['foreign Origin', { origin: 'https://evil.example' }],
    ['cross-site', { origin: APP, 'sec-fetch-site': 'cross-site' }],
  ])('CSRF: refuses %s', async (_n, headers) => {
    const res = await approvePost(post('/oauth/approve/decision', fields(), headers));
    expect(res.status).toBe(403);
    expect(mocks.approveConfirmation).not.toHaveBeenCalled();
  });

  it('unauthenticated users go to login and nothing is approved', async () => {
    mocks.currentUser.mockResolvedValue(null);
    const res = await approvePost(post('/oauth/approve/decision', fields()));
    expect(res.headers.get('location')).toBe(
      `/login?next=${encodeURIComponent(`/oauth/approve?c=${CONF_ID}`)}`,
    );
    expect(mocks.approveConfirmation).not.toHaveBeenCalled();
  });

  it('single use: the replay fails and shows an error, never a success', async () => {
    mocks.approveConfirmation
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new OAuthError('invalid_request', 'confirmation is not pending'));
    const ok = await approvePost(post('/oauth/approve/decision', fields()));
    const replay = await approvePost(post('/oauth/approve/decision', fields()));
    expect(ok.headers.get('location')).toBe(`/oauth/approve?c=${CONF_ID}`);
    expect(replay.headers.get('location')).toBe(
      `/oauth/approve?c=${CONF_ID}&error=invalid_request`,
    );
  });

  it('another user (or wrong nonce) is rejected by packages/oauth', async () => {
    mocks.approveConfirmation.mockRejectedValue(
      new OAuthError('invalid_request', 'approval nonce mismatch'),
    );
    const res = await approvePost(post('/oauth/approve/decision', fields({ approval_nonce: 'x' })));
    expect(res.headers.get('location')).toContain('error=invalid_request');
  });

  it('refuses a missing nonce without calling approve', async () => {
    const res = await approvePost(post('/oauth/approve/decision', fields({ approval_nonce: '' })));
    expect(res.headers.get('location')).toContain('error=invalid_request');
    expect(mocks.approveConfirmation).not.toHaveBeenCalled();
  });

  it('deny consumes the row; a failed deny shows an error', async () => {
    const res = await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' })));
    expect(res.headers.get('location')).toBe(`/oauth/approve?c=${CONF_ID}`);
    expect(mocks.approveConfirmation).not.toHaveBeenCalled();
    mocks.denyConfirmation.mockResolvedValue(false);
    const again = await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' })));
    expect(again.headers.get('location')).toContain('error=invalid_request');
  });

  it('a deny whose audit write fails is the generic error, not a 500', async () => {
    mocks.denyConfirmation.mockRejectedValue(new Error('audit down'));
    const res = await approvePost(post('/oauth/approve/decision', fields({ decision: 'deny' })));
    expect(res.status).toBe(303);
    expect(res.headers.get('location')).toContain('error=invalid_request');
  });

  it('a non-uuid confirmation id is a 400 and never echoed into a redirect', async () => {
    const res = await approvePost(post('/oauth/approve/decision', fields({ c: '//evil.example' })));
    expect(res.status).toBe(400);
    expect(res.headers.get('location')).toBeNull();
  });

  it('an unknown decision is a 400', async () => {
    const res = await approvePost(post('/oauth/approve/decision', fields({ decision: 'x' })));
    expect(res.status).toBe(400);
  });
});
