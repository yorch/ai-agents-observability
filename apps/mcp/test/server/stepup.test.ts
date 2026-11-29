import { approveConfirmation, type DbClient } from '@ai-agents-observability/oauth';
import { beforeEach, describe, expect, it } from 'vitest';
import { resetLastUsedThrottle } from '../../src/auth';
import { assertLiveInTx } from '../../src/auth/live';
import { WEB } from '../oauth/harness';
import { type McpHarness, makeMcpHarness, USER_A, USER_B } from './harness';
import { allTestTools, store } from './tools';

type Preview = {
  status: 'preview';
  confirm_token: string;
  approval_required: boolean;
  approval_url?: string;
  expires_in: number;
  tier: 1 | 2;
  will_change: string;
  diff: { field: string; before: unknown; after: unknown }[];
};

async function ready(
  scopes: string,
  opts: { role?: string; config?: Parameters<typeof makeMcpHarness>[0] } = {},
) {
  const h = await makeMcpHarness(opts.config ?? {});
  for (const t of allTestTools()) {
    h.registry.register(t);
  }
  if (opts.role) {
    h.db.one('user', (r) => r.id === USER_A).orgRole = opts.role;
  }
  const minted = await h.mint({ scopes });
  const { sessionId } = await h.init(minted.token);
  return { h, minted, sessionId, token: minted.token };
}

const preview = async (
  h: McpHarness,
  token: string,
  sessionId: string,
  tool = 'test_write_value',
  value = 'new',
) => {
  const res = await h.call(token, sessionId, tool, { confirm: false, value });
  expect(res.isError).toBe(false);
  return res.structured as unknown as Preview;
};

const apply = (
  h: McpHarness,
  token: string,
  sessionId: string,
  confirmToken: string | undefined,
  tool = 'test_write_value',
  value = 'new',
) =>
  h.call(token, sessionId, tool, {
    confirm: true,
    ...(confirmToken ? { confirm_token: confirmToken } : {}),
    value,
  });

beforeEach(() => {
  resetLastUsedThrottle();
  store.applied = [];
  store.value = 'v0';
  store.failNext = false;
  store.conflictsLeft = 0;
  store.skipAudit = false;
});

describe('tier-1 confirmation flow', () => {
  it('previews without writing, issuing a server-side one-time token bound to the call', async () => {
    const { h, minted, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    expect(p).toMatchObject({
      approval_required: false,
      expires_in: 300,
      status: 'preview',
      tier: 1,
      will_change: 'Set the value',
    });
    expect(p.approval_url).toBeUndefined();
    expect(p.diff[0]).toEqual({
      after: { untrusted: true, value: 'new' },
      before: { untrusted: true, value: 'v0' },
      field: 'value',
    });
    expect(store.applied).toEqual([]);

    const row = h.db.one('oAuthConfirmation');
    expect(row).toMatchObject({
      clientId: 'client-one',
      familyId: minted.familyId,
      mcpSessionId: sessionId,
      tier: 1,
      tool: 'test_write_value',
      userId: USER_A,
    });
    // Only the hash is stored.
    expect(JSON.stringify(row)).not.toContain(p.confirm_token);
    expect(row.beforeHash).toBeTypeOf('string');
  });

  it('applies exactly once: writes, audits in the same transaction, then refuses a replay', async () => {
    const { h, minted, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    const done = await apply(h, token, sessionId, p.confirm_token);
    expect(done.isError).toBe(false);
    expect(done.structured).toMatchObject({
      result: { value: { untrusted: true, value: 'new' } },
      status: 'applied',
    });
    expect((done.structured as { audit_log_id: string }).audit_log_id).toBeTypeOf('string');
    expect(store.applied).toEqual(['new']);

    const audit = h.db.audits('PRIVACY_POLICY_CHANGED');
    expect(audit).toHaveLength(1);
    expect(h.db.auditContexts[0]).toMatchObject({
      channel: 'MCP',
      clientId: 'client-one',
      tokenJti: minted.jti,
      toolName: 'test_write_value',
    });
    expect(h.db.one('oAuthConfirmation').consumedAt).not.toBeNull();

    store.value = 'new';
    const replay = await apply(h, token, sessionId, p.confirm_token);
    expect(replay.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual(['new']);
    expect(h.db.audits('PRIVACY_POLICY_CHANGED')).toHaveLength(1);
  });

  it('requires a confirm_token with confirm:true', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const res = await apply(h, token, sessionId, undefined);
    expect(res.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual([]);
  });

  it('rejects a token used with different arguments, and keeps it usable for the real ones', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId, 'test_write_value', 'previewed');
    const tampered = await apply(h, token, sessionId, p.confirm_token, 'test_write_value', 'other');
    expect(tampered.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual([]);
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
    const real = await apply(h, token, sessionId, p.confirm_token, 'test_write_value', 'previewed');
    expect(real.isError).toBe(false);
    expect(store.applied).toEqual(['previewed']);
  });

  it('rejects a token from another user, another session and another tool', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);

    const b = await h.mint({ scopes: 'me:read me:write', userId: USER_B });
    const bs = await h.init(b.token);
    expect((await apply(h, b.token, bs.sessionId, p.confirm_token)).errorBody?.error.code).toBe(
      'confirmation_required',
    );

    const second = await h.init(token);
    expect((await apply(h, token, second.sessionId, p.confirm_token)).errorBody?.error.code).toBe(
      'confirmation_required',
    );

    expect(
      (await apply(h, token, sessionId, p.confirm_token, 'test_failing_write')).errorBody?.error
        .code,
    ).toBe('confirmation_required');

    // Another client's token family of the same user.
    const c2 = await h.mint({ clientId: 'client-two', scopes: 'me:read me:write' });
    const c2s = await h.init(c2.token);
    expect((await apply(h, c2.token, c2s.sessionId, p.confirm_token)).errorBody?.error.code).toBe(
      'confirmation_required',
    );

    expect(store.applied).toEqual([]);
    // The legitimate holder can still apply it.
    expect((await apply(h, token, sessionId, p.confirm_token)).isError).toBe(false);
  });

  it('rejects an expired confirmation', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    h.clock.now = new Date(h.clock.now.getTime() + 6 * 60_000);
    const fresh = await h.mint({
      familyId: h.db.one('oAuthConfirmation').familyId as string,
      scopes: 'me:read me:write',
    });
    const res = await apply(h, fresh.token, sessionId, p.confirm_token);
    expect(res.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual([]);
  });

  it('returns conflict, and rolls back the consumption, when the target changed since the preview', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    store.value = 'changed-by-someone-else';
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.errorBody?.error.code).toBe('conflict');
    expect(store.applied).toEqual([]);
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
  });

  it('rolls back the consumption and the audit row when the handler throws', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    store.failNext = true;
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.errorBody?.error.code).toBe('internal');
    expect(res.raw).not.toContain('exploded');
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
    expect(h.db.audits()).toHaveLength(0);
    // Not consumed, so a retry within the TTL works.
    expect((await apply(h, token, sessionId, p.confirm_token)).isError).toBe(false);
  });

  it('retries the write transaction once on a deadlock/serialization conflict without double-writing audit', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    store.conflictsLeft = 1;
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.isError).toBe(false);
    expect(h.db.one('oAuthConfirmation').consumedAt).not.toBeNull();
    // The failed attempt's audit row was rolled back with it: exactly one survives.
    expect(h.db.audits()).toHaveLength(1);
    expect(store.value).toBe('new');
    // Still single use after the retry.
    expect((await apply(h, token, sessionId, p.confirm_token)).isError).toBe(true);
  });

  it('retries only once: a second conflict surfaces as conflict and leaves the token reusable', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    store.conflictsLeft = 2;
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.errorBody?.error.code).toBe('conflict');
    expect(h.db.audits()).toHaveLength(0);
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
    expect((await apply(h, token, sessionId, p.confirm_token)).isError).toBe(false);
  });

  it('rolls back a write that did not audit (fail closed)', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    store.skipAudit = true;
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.errorBody?.error.code).toBe('audit_unavailable');
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
  });

  it('rolls back everything when the audit insert itself fails', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId);
    Object.defineProperty(h.db, 'auditLog', {
      configurable: true,
      get: () => ({
        create: async () => {
          throw new Error('audit down');
        },
      }),
    });
    const res = await apply(h, token, sessionId, p.confirm_token);
    expect(res.isError).toBe(true);
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
  });

  it('surfaces a typed error from the handler', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const p = await preview(h, token, sessionId, 'test_failing_write');
    const res = await apply(h, token, sessionId, p.confirm_token, 'test_failing_write');
    expect(res.errorBody?.error).toMatchObject({ code: 'conflict', message: 'Already exists' });
  });

  it('403s the preview itself when the write scope is missing', async () => {
    const { h, sessionId, token } = await ready('me:read');
    const res = await h.post(
      {
        id: 1,
        jsonrpc: '2.0',
        method: 'tools/call',
        params: { arguments: { confirm: false, value: 'x' }, name: 'test_write_value' },
      },
      { sessionId, token },
    );
    expect(res.status).toBe(403);
    expect(h.db.rows('oAuthConfirmation')).toHaveLength(0);
  });

  it('requires confirm to be sent explicitly', async () => {
    const { h, sessionId, token } = await ready('me:read me:write');
    const res = await h.call(token, sessionId, 'test_write_value', { value: 'x' });
    expect(res.errorBody?.error.code).toBe('invalid_input');
    expect(h.db.rows('oAuthConfirmation')).toHaveLength(0);
  });
});

describe('tier-2 writes need out-of-band web approval', () => {
  const T2 = 'me:read admin:privilege';

  async function tier2(h: McpHarness, token: string, sessionId: string) {
    return preview(h, token, sessionId, 'test_admin_write', 'priv');
  }

  it('returns an approval_url on the web host and refuses to apply before approval', async () => {
    const { h, sessionId, token } = await ready(T2, { role: 'ORG_ADMIN' });
    const p = await tier2(h, token, sessionId);
    const row = h.db.one('oAuthConfirmation');
    expect(p.tier).toBe(2);
    expect(p.approval_required).toBe(true);
    expect(p.approval_url).toBe(`${WEB}/oauth/approve?c=${row.id as string}`);
    expect(p.expires_in).toBe(600);
    expect(row.approvalNonce).toBeTypeOf('string');

    // An auto-accepting client (it can say "yes" to anything) still cannot complete it:
    // nothing it can send sets approved_at.
    const res = await apply(h, token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(res.errorBody?.error.code).toBe('approval_required');
    expect(store.applied).toEqual([]);
    // Not consumed by the failed attempt.
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
  });

  it('applies after the web approval, once, and not after expiry', async () => {
    const { h, sessionId, token } = await ready(T2, { role: 'ORG_ADMIN' });
    const p = await tier2(h, token, sessionId);
    const row = h.db.one('oAuthConfirmation');
    await approveConfirmation(h.db.asDb(), {
      approvalNonce: row.approvalNonce as string,
      id: row.id as string,
      now: h.clock.now,
      userId: USER_A,
    });
    const done = await apply(h, token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(done.isError).toBe(false);
    expect(store.applied).toEqual(['admin:priv']);
    const replay = await apply(h, token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(replay.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual(['admin:priv']);
  });

  it('refuses an approved token after the 10 minute expiry', async () => {
    const { h, sessionId, token } = await ready(T2, { role: 'ORG_ADMIN' });
    const p = await tier2(h, token, sessionId);
    const row = h.db.one('oAuthConfirmation');
    await approveConfirmation(h.db.asDb(), {
      approvalNonce: row.approvalNonce as string,
      id: row.id as string,
      now: h.clock.now,
      userId: USER_A,
    });
    h.clock.now = new Date(h.clock.now.getTime() + 11 * 60_000);
    const fresh = await h.mint({ familyId: row.familyId as string, scopes: T2 });
    const res = await apply(h, fresh.token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(res.errorBody?.error.code).toBe('confirmation_required');
    expect(store.applied).toEqual([]);
  });

  it('refuses when the actor was demoted while the approval was pending', async () => {
    const { h, sessionId, token } = await ready(T2, { role: 'ORG_ADMIN' });
    const p = await tier2(h, token, sessionId);
    const row = h.db.one('oAuthConfirmation');
    await approveConfirmation(h.db.asDb(), {
      approvalNonce: row.approvalNonce as string,
      id: row.id as string,
      now: h.clock.now,
      userId: USER_A,
    });
    h.db.one('user', (r) => r.id === USER_A).orgRole = 'MEMBER';
    const res = await apply(h, token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(res.isError).toBe(true);
    expect(res.errorBody?.error.code).toBe('forbidden');
    expect(store.applied).toEqual([]);
  });

  it('refuses when the role changes between request start and the write (in-transaction recheck)', async () => {
    const { h, sessionId, token } = await ready(T2, { role: 'ORG_ADMIN' });
    const p = await tier2(h, token, sessionId);
    const row = h.db.one('oAuthConfirmation');
    await approveConfirmation(h.db.asDb(), {
      approvalNonce: row.approvalNonce as string,
      id: row.id as string,
      now: h.clock.now,
      userId: USER_A,
    });
    // The demotion commits after the request was authenticated but before the row lock.
    const rawDb = h.db as unknown as {
      $queryRaw: (s: TemplateStringsArray, ...v: unknown[]) => Promise<unknown>;
    };
    const original = rawDb.$queryRaw;
    rawDb.$queryRaw = async (strings, ...values) =>
      strings.join('?').includes('FROM users')
        ? [{ deactivated_at: null, org_role: 'MEMBER' }]
        : original(strings, ...values);
    const res = await apply(h, token, sessionId, p.confirm_token, 'test_admin_write', 'priv');
    expect(res.errorBody?.error.code).toBe('forbidden');
    expect(store.applied).toEqual([]);
    expect(h.db.one('oAuthConfirmation').consumedAt).toBeNull();
  });
});

describe('assertLiveInTx', () => {
  async function principalFor(h: McpHarness, scopes = 'me:read') {
    const m = await h.mint({ scopes });
    return {
      m,
      principal: {
        channel: {
          clientId: 'client-one',
          familyId: m.familyId,
          jti: m.jti,
          kind: 'mcp' as const,
          scopes: new Set(['me:read' as const]),
        },
        orgRole: 'MEMBER' as const,
        userId: USER_A,
      },
    };
  }
  const live = (
    h: McpHarness,
    p: Awaited<ReturnType<typeof principalFor>>['principal'],
    need = null as null | ((r: string) => boolean),
  ) => (h.db as unknown as DbClient).$transaction((tx) => assertLiveInTx(tx, p, need));

  it('passes for an active user with a live token and family', async () => {
    const h = await makeMcpHarness();
    const { principal } = await principalFor(h);
    await expect(live(h, principal)).resolves.toMatchObject({ orgRole: 'MEMBER', userId: USER_A });
  });

  it('refuses a deactivated user, a demotion below the predicate, a revoked jti and a revoked family', async () => {
    const h = await makeMcpHarness();
    const { m, principal } = await principalFor(h);

    await expect(live(h, principal, (r) => r === 'ORG_ADMIN')).rejects.toMatchObject({
      code: 'forbidden',
    });

    h.db.one('oAuthToken', (r) => r.id === m.jti).revokedAt = new Date();
    await expect(live(h, principal)).rejects.toMatchObject({ code: 'forbidden' });
    h.db.one('oAuthToken', (r) => r.id === m.jti).revokedAt = null;

    h.db.rows('oAuthToken').push({
      clientId: 'client-one',
      familyId: m.familyId,
      id: 'r',
      kind: 'REFRESH',
      revokedAt: new Date(),
      revokedReason: 'revoked',
      userId: USER_A,
    });
    await expect(live(h, principal)).rejects.toMatchObject({ code: 'forbidden' });
    h.db.rows('oAuthToken').pop();

    h.db.one('user', (r) => r.id === USER_A).deactivatedAt = new Date();
    await expect(live(h, principal)).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('refuses a token row that belongs to another client, family or user', async () => {
    const h = await makeMcpHarness();
    const { principal } = await principalFor(h);
    await expect(
      live(h, { ...principal, channel: { ...principal.channel, clientId: 'other' } }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(
      live(h, { ...principal, channel: { ...principal.channel, familyId: 'other' } }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(live(h, { ...principal, userId: USER_B })).rejects.toMatchObject({
      code: 'forbidden',
    });
  });
});
