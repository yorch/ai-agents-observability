import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  allowedOrg: undefined as string | undefined,
  createAudit: vi.fn(),
  identity: vi.fn(),
  isOrgMember: vi.fn(),
  issueHookToken: vi.fn(),
  signIn: vi.fn(),
}));

vi.mock('@ai-agents-observability/auth', () => ({
  issueHookToken: mocks.issueHookToken,
  pollDeviceFlow: async () => ({ access_token: 'gho_x', status: 'authorized' }),
}));
vi.mock('@/lib/auth-provider', () => ({
  getProvider: () => ({ identityFromToken: mocks.identity, isOrgMember: mocks.isOrgMember }),
}));
vi.mock('@/lib/config', () => ({
  getConfig: () => ({
    githubAllowedOrg: mocks.allowedOrg,
    githubOAuthClientId: 'id',
    githubOAuthClientSecret: 'secret',
    hookTokenTtlDays: 365,
  }),
}));
vi.mock('@/lib/ensure-visibility-policy', () => ({ ensureVisibilityPolicy: vi.fn() }));
vi.mock('@/lib/github-sign-in', () => ({ signInGitHubUser: mocks.signIn }));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), error: vi.fn(), info: vi.fn(), warn: vi.fn() },
}));
vi.mock('@/lib/prisma', () => ({
  getPrisma: () => ({
    $transaction: (fn: (tx: unknown) => unknown) => fn({ auditLog: { create: mocks.createAudit } }),
  }),
}));

import { POST } from '../src/app/api/auth/device/poll/route';

const poll = (extra: object = {}) =>
  POST(
    new Request('http://x/api/auth/device/poll', {
      body: JSON.stringify({ device_code: crypto.randomUUID(), ...extra }),
      method: 'POST',
    }),
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.allowedOrg = undefined;
  mocks.createAudit.mockResolvedValue({});
  mocks.identity.mockResolvedValue({ external_id: '7', raw: { login: 'carol' } });
  mocks.isOrgMember.mockResolvedValue(true);
  mocks.issueHookToken.mockResolvedValue('cct_hook');
  mocks.signIn.mockResolvedValue({ githubLogin: 'carol', ok: true, userId: 'u1' });
});

describe('POST /api/auth/device/poll', () => {
  it.each([
    ['a hostname', 'anns-laptop', 'anns-laptop'],
    ['control characters and length', ` a\n\u202eb${'x'.repeat(200)}`, `a b${'x'.repeat(97)}`],
    ['nothing, from an older CLI', undefined, undefined],
    ['a value of the wrong type', 7, undefined],
  ])('labels the token with the machine: %s', async (_, machine, label) => {
    expect((await poll({ machine })).status).toBe(200);
    expect(mocks.issueHookToken).toHaveBeenCalledWith(expect.anything(), 'u1', 365, label);
  });

  it('refuses an oversized device code before it is stored or sent anywhere', async () => {
    const res = await poll({ device_code: 'x'.repeat(129) });
    expect(res.status).toBe(400);
    expect(mocks.identity).not.toHaveBeenCalled();
  });

  it('issues an audited hook token', async () => {
    const res = await poll();
    expect(await res.json()).toEqual({
      github_login: 'carol',
      hook_token: 'cct_hook',
      status: 'authorized',
    });
    expect(mocks.createAudit.mock.calls[0]?.[0].data).toMatchObject({
      action: 'HOOK_TOKEN_ISSUED',
      targetUserId: 'u1',
    });
  });

  it('issues nothing to a deactivated account', async () => {
    mocks.signIn.mockResolvedValue({ ok: false, reason: 'account_deactivated', userId: 'u1' });
    expect((await poll()).status).toBe(403);
    expect(mocks.issueHookToken).not.toHaveBeenCalled();
  });

  it('hands out no token when its audit row cannot be written', async () => {
    mocks.createAudit.mockRejectedValue(new Error('db down'));
    const res = await poll();
    expect(res.status).toBe(500);
    expect(await res.text()).not.toContain('cct_hook');
  });

  it('refuses a non-member before touching any account', async () => {
    mocks.allowedOrg = 'acme';
    mocks.isOrgMember.mockResolvedValue(false);
    expect((await poll()).status).toBe(403);
    expect(mocks.signIn).not.toHaveBeenCalled();
  });
});
