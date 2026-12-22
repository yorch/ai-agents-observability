import type { OrgRole } from '@ai-agents-observability/db';
import { SCOPES, type Scope } from '@ai-agents-observability/schemas';
import { describe, expect, it, vi } from 'vitest';

import {
  approvalPath,
  approvalView,
  confirmationStatus,
  consentPath,
  denyConfirmation,
  describeRedirect,
  displayClientName,
  grantableScopes,
  groupChanges,
  groupConnections,
  isSameOriginPost,
  parseConsentError,
  prepareConsent,
  quoteUntrusted,
  redirectMatchesRegistered,
  selectScopes,
  splitByTier,
} from '../src/lib/oauth-consent';

const facts = (orgRole: OrgRole, over: { isTeamLead?: boolean; hasActiveGrant?: boolean } = {}) =>
  grantableScopes({ hasActiveGrant: false, isTeamLead: false, orgRole, ...over });

describe('grantableScopes (role filter)', () => {
  it('a plain member can use only own-data scopes', () => {
    expect(facts('MEMBER')).toEqual(['me:read', 'me:write', 'me:privacy', 'me:destructive']);
  });

  it('admin scopes and org scopes are never offered to non-admins', () => {
    for (const role of ['MEMBER', 'VIEWER_AGGREGATE', 'INVESTIGATOR'] as const) {
      const got = facts(role, { hasActiveGrant: false, isTeamLead: true });
      expect(got.filter((s) => s.startsWith('admin:'))).toEqual([]);
      expect(got).not.toContain('org:sessions');
    }
  });

  it('org_admin gets admin and org scopes but NOT team:transcripts without a lead role', () => {
    const got = facts('ORG_ADMIN');
    expect(got).toEqual(expect.arrayContaining(['admin:read', 'admin:write', 'admin:privilege']));
    expect(got).toContain('team:read');
    expect(got).toContain('org:sessions');
    expect(got).not.toContain('team:transcripts');
  });

  it('team:transcripts and team:read follow the team lead role', () => {
    expect(facts('MEMBER', { isTeamLead: true })).toEqual(
      expect.arrayContaining(['team:read', 'team:transcripts']),
    );
  });

  it('a member holding an active grant may consent to org:sessions', () => {
    expect(facts('MEMBER', { hasActiveGrant: true })).toContain('org:sessions');
  });

  it('grants:request is for org_admin and investigator only', () => {
    expect(facts('INVESTIGATOR')).toContain('grants:request');
    expect(facts('VIEWER_AGGREGATE')).not.toContain('grants:request');
    expect(facts('MEMBER')).not.toContain('grants:request');
  });

  it('org:read excludes a plain member', () => {
    expect(facts('VIEWER_AGGREGATE')).toContain('org:read');
    expect(facts('MEMBER')).not.toContain('org:read');
  });
});

describe('selectScopes (subset check only)', () => {
  const requested: Scope[] = ['me:read', 'me:write', 'admin:read'];
  const grantable: Scope[] = ['me:read', 'me:write'];

  it('accepts a subset of requested AND grantable', () => {
    expect(selectScopes(['me:write'], requested, grantable)).toEqual({
      ok: true,
      scopes: ['me:write'],
    });
  });

  it('refuses a scope that was not requested', () => {
    expect(selectScopes(['me:privacy'], requested, ['me:privacy', ...grantable])).toEqual({
      error: 'invalid_scope',
      ok: false,
    });
  });

  it('refuses a requested scope the live role cannot use', () => {
    expect(selectScopes(['me:read', 'admin:read'], requested, grantable)).toEqual({
      error: 'invalid_scope',
      ok: false,
    });
  });

  it('refuses unknown and non-string values rather than trimming them', () => {
    expect(selectScopes(['me:read', 'root'], requested, grantable).ok).toBe(false);
    expect(selectScopes([42 as unknown, 'me:read'], requested, grantable).ok).toBe(false);
    expect(selectScopes([new Blob([])], requested, grantable).ok).toBe(false);
  });

  it('an empty selection is its own error', () => {
    expect(selectScopes([], requested, grantable)).toEqual({ error: 'no_scope', ok: false });
  });

  it('collapses duplicates and returns SCOPES order', () => {
    const r = selectScopes(['me:write', 'me:read', 'me:read'], requested, grantable);
    expect(r).toEqual({ ok: true, scopes: ['me:read', 'me:write'] });
  });
});

describe('splitByTier', () => {
  it('separates step-up scopes', () => {
    const { tier1, tier2 } = splitByTier(SCOPES);
    expect(tier2).toEqual(
      expect.arrayContaining(['me:privacy', 'me:destructive', 'team:transcripts', 'org:sessions']),
    );
    expect(tier1).not.toContain('admin:privilege');
    expect(tier1.length + tier2.length).toBe(SCOPES.length);
  });
});

describe('isSameOriginPost (CSRF)', () => {
  const h = (o: Record<string, string>) => new Headers(o);
  const ORIGIN = 'https://app.example.com';

  it('accepts the exact app origin', () => {
    expect(isSameOriginPost(h({ origin: ORIGIN }), ORIGIN)).toBe(true);
    expect(isSameOriginPost(h({ origin: ORIGIN, 'sec-fetch-site': 'same-origin' }), ORIGIN)).toBe(
      true,
    );
  });

  it('refuses a missing, null, or foreign Origin', () => {
    expect(isSameOriginPost(h({}), ORIGIN)).toBe(false);
    expect(isSameOriginPost(h({ origin: 'null' }), ORIGIN)).toBe(false);
    expect(isSameOriginPost(h({ origin: 'https://evil.example' }), ORIGIN)).toBe(false);
    expect(isSameOriginPost(h({ origin: 'https://app.example.com.evil.example' }), ORIGIN)).toBe(
      false,
    );
    expect(isSameOriginPost(h({ origin: 'http://app.example.com' }), ORIGIN)).toBe(false);
  });

  it('refuses a cross-site Sec-Fetch-Site even with a matching Origin', () => {
    expect(isSameOriginPost(h({ origin: ORIGIN, 'sec-fetch-site': 'cross-site' }), ORIGIN)).toBe(
      false,
    );
    expect(isSameOriginPost(h({ origin: ORIGIN, 'sec-fetch-site': 'same-site' }), ORIGIN)).toBe(
      false,
    );
  });
});

describe('internal paths never carry attacker input', () => {
  const ID = 'A'.repeat(43);
  it('consentPath only accepts a well-formed request id', () => {
    expect(consentPath(ID)).toBe(`/oauth/consent?request=${ID}`);
    expect(consentPath(ID, 'no_scope')).toBe(`/oauth/consent?request=${ID}&error=no_scope`);
    expect(consentPath('/\\evil.example')).toBeNull();
    expect(consentPath('https://evil.example')).toBeNull();
    expect(consentPath(`${ID}&x=1`)).toBeNull();
  });

  it('approvalPath only accepts a uuid', () => {
    const u = '917ae065-bc20-4c85-8fe1-028bcb440839';
    expect(approvalPath(u)).toBe(`/oauth/approve?c=${u}`);
    expect(approvalPath('//evil.example')).toBeNull();
  });

  it('error codes are a closed set', () => {
    expect(parseConsentError('no_scope')).toBe('no_scope');
    expect(parseConsentError('<script>')).toBeNull();
    expect(parseConsentError('constructor')).toBeNull();
    expect(parseConsentError('__proto__')).toBeNull();
  });
});

describe('redirectMatchesRegistered (open-redirect backstop)', () => {
  it('accepts the registered target with added parameters', () => {
    expect(
      redirectMatchesRegistered(
        'https://client.example/cb?code=x&iss=y',
        'https://client.example/cb',
      ),
    ).toBe(true);
    expect(redirectMatchesRegistered('cursor://anysphere/cb?code=x', 'cursor://anysphere/cb')).toBe(
      true,
    );
    expect(
      redirectMatchesRegistered('http://127.0.0.1:4455/cb?code=x', 'http://127.0.0.1:4455/cb'),
    ).toBe(true);
    expect(redirectMatchesRegistered('http://[::1]:4455/cb?code=x', 'http://[::1]:4455/cb')).toBe(
      true,
    );
  });

  it('refuses a different host, scheme, path or garbage', () => {
    const reg = 'https://client.example/cb';
    expect(redirectMatchesRegistered('https://evil.example/cb?code=x', reg)).toBe(false);
    expect(redirectMatchesRegistered('http://client.example/cb?code=x', reg)).toBe(false);
    expect(redirectMatchesRegistered('https://client.example/other', reg)).toBe(false);
    expect(redirectMatchesRegistered('javascript:alert(1)', reg)).toBe(false);
    expect(redirectMatchesRegistered('not a url', reg)).toBe(false);
  });
});

describe('quoteUntrusted', () => {
  it('truncates to 40 characters keeping head AND tail, and says so', () => {
    const q = quoteUntrusted(`${'x'.repeat(60)}-DISCRIMINATOR`);
    expect(q.value).toHaveLength(40);
    expect(q.truncated).toBe(true);
    expect(q.value).toContain('\u2026');
    expect(q.value.endsWith('DISCRIMINATOR')).toBe(true);
    // Two ids that differ only at the end stay distinguishable.
    expect(quoteUntrusted(`${'a'.repeat(80)}1`).value).not.toBe(
      quoteUntrusted(`${'a'.repeat(80)}2`).value,
    );
    expect(quoteUntrusted('short')).toEqual({ truncated: false, value: 'short' });
  });

  it('strips control and bidi-override characters', () => {
    const q = quoteUntrusted(
      ['a', String.fromCharCode(0), 'b', String.fromCharCode(0x202e), 'c\nd'].join(''),
    );
    expect(q.value).toBe('a b c d');
  });
});

describe('approvalView (what the approver sees)', () => {
  const ut = (value: string) => ({ untrusted: true, value });
  const summary = (over: Record<string, unknown> = {}) => ({
    diff: [{ after: ut('LEAD'), before: ut('MEMBER'), field: 'role' }],
    targets: ['u1'],
    title: 'Set a role',
    tool: 'admin_set_team_role',
    will_change: 'Change the role of this person',
    ...over,
  });

  it('shows the sentence, unwrapped before and after values, and the targets', () => {
    expect(
      approvalView(
        summary({
          diff: [
            { after: ut('LEAD'), before: ut('MEMBER'), field: 'role' },
            { after: true, before: null, field: 'enabled' },
            { after: 24, before: 0, field: 'hours' },
          ],
        }),
      ),
    ).toEqual({
      changes: [
        { after: 'LEAD', before: 'MEMBER', field: 'role' },
        { after: 'true', before: null, field: 'enabled' },
        { after: '24', before: '0', field: 'hours' },
      ],
      complete: true,
      targets: ['u1'],
      willChange: 'Change the role of this person',
    });
  });

  it('drops nothing from the largest approval a tool can ask for (20 grants)', () => {
    const diff = Array.from({ length: 103 }, (_, i) => ({
      after: ut(`${'r'.repeat(1000)}#${i}`),
      before: null,
      field: `grant ${i}: reason they gave`,
    }));
    const v = approvalView(
      summary({ diff, targets: Array.from({ length: 20 }, (_, i) => `g${i}`) }),
    );
    expect(v.complete).toBe(true);
    expect(v.changes).toHaveLength(103);
    expect(v.changes[102]?.after).toHaveLength(1004);
    expect(v.targets).toHaveLength(20);
  });

  it.each([
    [
      'an over-long value',
      summary({ diff: [{ after: 'x'.repeat(2001), before: null, field: 'f' }] }),
    ],
    ['too many changes', summary({ diff: Array(201).fill({ after: 1, before: 0, field: 'f' }) })],
    ['too many targets', summary({ targets: Array(101).fill('t') })],
    [
      'an entry it cannot read',
      summary({ diff: [{ after: { role: 'x' }, before: null, field: 'f' }] }),
    ],
    ['an entry without a field', summary({ diff: [{ after: 1, before: 0 }] })],
    ['no changes', summary({ diff: [] })],
    ['no sentence', summary({ will_change: undefined })],
    ['no summary', null],
    ['a scalar summary', 'hi'],
  ])('is not complete, so not approvable, with %s', (_n, s) => {
    expect(approvalView(s).complete).toBe(false);
  });

  it('removes control and bidi characters from fields and values', () => {
    const v = approvalView(
      summary({ diff: [{ after: ut('a\u202Eb'), before: null, field: 'x\u0000y' }] }),
    );
    expect(v.changes[0]).toEqual({ after: 'a b', before: null, field: 'x y' });
  });
});

describe('confirmationStatus', () => {
  const now = new Date('2026-01-01T00:10:00Z');
  const future = new Date('2026-01-01T00:20:00Z');
  const past = new Date('2026-01-01T00:05:00Z');
  it('classifies', () => {
    expect(confirmationStatus({ approvedAt: null, consumedAt: null, expiresAt: future }, now)).toBe(
      'pending',
    );
    expect(confirmationStatus({ approvedAt: null, consumedAt: null, expiresAt: past }, now)).toBe(
      'expired',
    );
    expect(confirmationStatus({ approvedAt: now, consumedAt: null, expiresAt: future }, now)).toBe(
      'approved',
    );
    expect(confirmationStatus({ approvedAt: now, consumedAt: now, expiresAt: future }, now)).toBe(
      'consumed',
    );
    expect(confirmationStatus({ approvedAt: null, consumedAt: now, expiresAt: future }, now)).toBe(
      'denied',
    );
    // Approved but not used in time: the agent can no longer apply it.
    expect(confirmationStatus({ approvedAt: past, consumedAt: null, expiresAt: past }, now)).toBe(
      'approval_expired',
    );
  });
});

describe('groupChanges', () => {
  const change = (field: string) => ({ after: 'a', before: null, field });
  it('puts consecutive changes about one thing together and drops none', () => {
    const groups = groupChanges([
      change('role'),
      change('grant 1 of 2: person'),
      change('grant 1 of 2: reason'),
      change('grant 2 of 2: person'),
    ]);
    expect(groups.map((g) => [g.label, g.changes.map((c) => c.field)])).toEqual([
      [null, ['role']],
      ['grant 1 of 2', ['person', 'reason']],
      ['grant 2 of 2', ['person']],
    ]);
  });
});

describe('denyConfirmation', () => {
  const now = new Date('2026-01-01T00:00:00Z');
  const ID = '917ae065-bc20-4c85-8fe1-028bcb440839';
  const row = (over: Record<string, unknown> = {}) => ({
    approvalNonce: 'nonce-1',
    approvedAt: null,
    clientId: 'client-1',
    consumedAt: null,
    expiresAt: new Date(now.getTime() + 60_000),
    id: ID,
    summary: { secretArg: 'never-recorded' },
    tier: 2,
    tool: 'admin_set_retention',
    userId: 'u1',
    ...over,
  });
  const dbWith = (r: unknown, count = 1, auditFails = false) => {
    const auditCreate = vi.fn(async (_a: unknown) => {
      if (auditFails) {
        throw new Error('audit down');
      }
      return {};
    });
    const tx = {
      auditLog: { create: auditCreate },
      oAuthConfirmation: { updateMany: vi.fn(async () => ({ count })) },
    };
    return {
      $transaction: vi.fn(async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
      auditCreate,
      oAuthConfirmation: {
        findUnique: vi.fn(async () => r),
        updateMany: tx.oAuthConfirmation.updateMany,
      },
    };
  };

  it('denies the owner with the right nonce, exactly once', async () => {
    const db = dbWith(row());
    expect(
      await denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: ID, now, userId: 'u1' }),
    ).toBe(true);
    expect(db.oAuthConfirmation.updateMany).toHaveBeenCalledOnce();
    expect(db.auditCreate).toHaveBeenCalledOnce();
    const call = db.auditCreate.mock.calls[0] as unknown as [{ data: Record<string, unknown> }];
    const data = call[0].data;
    expect(data).toMatchObject({
      action: 'MCP_STEPUP_DENIED',
      actorUserId: 'u1',
      // identical shape to the approve row: channel MCP, client id, tool in justification
      context: { create: { channel: 'MCP', clientId: 'client-1' } },
      justification: 'admin_set_retention',
    });
    expect(JSON.stringify(data)).not.toMatch(/requestId|toolName/);
    // ids only: no arguments, summary or nonce anywhere in the row
    expect(JSON.stringify(data)).not.toMatch(/never-recorded|nonce-1/);
    const again = dbWith(row({ approvalNonce: null, consumedAt: now }));
    expect(
      await denyConfirmation(again as never, {
        approvalNonce: 'nonce-1',
        id: ID,
        now,
        userId: 'u1',
      }),
    ).toBe(false);
  });

  it('records the request ip and a bounded, control-free user agent on the deny row', async () => {
    const db = dbWith(row());
    await denyConfirmation(db as never, {
      approvalNonce: 'nonce-1',
      id: ID,
      ip: '203.0.113.9',
      now,
      userAgent: `Evil\r\nInjected: 1\u0000${'A'.repeat(1000)}`,
      userId: 'u1',
    });
    const call = db.auditCreate.mock.calls[0] as unknown as [{ data: Record<string, unknown> }];
    const data = call[0].data;
    expect(data.ip).toBe('203.0.113.9');
    const ua = data.userAgent as string;
    expect(ua.length).toBe(256);
    expect([...ua].every((c) => c.charCodeAt(0) > 31)).toBe(true);
    expect(ua.startsWith('Evil  Injected: 1 AAA')).toBe(true);
  });

  it('stores null ip and user agent when the request carried none', async () => {
    const db = dbWith(row());
    await denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: ID, now, userId: 'u1' });
    const call = db.auditCreate.mock.calls[0] as unknown as [{ data: Record<string, unknown> }];
    expect(call[0].data).toMatchObject({ ip: null, userAgent: null });
  });

  it.each([
    ['another user', { userId: 'u2' }],
    ['tier 1', { tier: 1 }],
    ['already approved', { approvedAt: now }],
    ['expired', { expiresAt: new Date(now.getTime() - 1) }],
  ])('refuses %s', async (_n, over) => {
    const db = dbWith(row(over));
    expect(
      await denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: ID, now, userId: 'u1' }),
    ).toBe(false);
    expect(db.oAuthConfirmation.updateMany).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it('refuses a wrong nonce and a malformed id', async () => {
    const db = dbWith(row());
    expect(
      await denyConfirmation(db as never, { approvalNonce: 'nope', id: ID, now, userId: 'u1' }),
    ).toBe(false);
    expect(
      await denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: 'x', now, userId: 'u1' }),
    ).toBe(false);
    expect(db.oAuthConfirmation.updateMany).not.toHaveBeenCalled();
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it('loses a race (0 rows updated) and writes no audit row', async () => {
    const db = dbWith(row(), 0);
    expect(
      await denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: ID, now, userId: 'u1' }),
    ).toBe(false);
    expect(db.auditCreate).not.toHaveBeenCalled();
  });

  it('fails closed when the in-transaction audit insert fails (error propagates for rollback)', async () => {
    const db = dbWith(row(), 1, true);
    await expect(
      denyConfirmation(db as never, { approvalNonce: 'nonce-1', id: ID, now, userId: 'u1' }),
    ).rejects.toThrow('audit down');
  });
});

describe('prepareConsent', () => {
  const user = { id: 'u1', orgRole: 'MEMBER' as OrgRole };
  const pending = (over: Record<string, unknown> = {}) => ({
    clientId: 'c1',
    clientName: 'Cursor',
    consentNonce: 'n',
    expiresAt: new Date(Date.now() + 60_000),
    id: 'A'.repeat(43),
    redirectUri: 'cursor://anysphere/cb',
    resource: 'r',
    scopes: ['me:read', 'me:privacy', 'admin:read'] as Scope[],
    state: null,
    ...over,
  });
  const db = (consent: unknown = null) =>
    ({
      accessGrant: { findFirst: vi.fn(async () => null) },
      oAuthConsent: { findUnique: vi.fn(async () => consent) },
      teamMember: { findFirst: vi.fn(async () => null) },
    }) as never;

  it('unavailable when there is no pending request', async () => {
    expect(await prepareConsent(db(), user, null, {})).toEqual({
      kind: 'unavailable',
    });
  });

  it('offers only role-usable scopes and pre-ticks nothing for a client never allowed before', async () => {
    const v = await prepareConsent(db(), user, pending() as never, {});
    expect(v.kind).toBe('render');
    if (v.kind !== 'render') {
      return;
    }
    expect(v.offered).toEqual(['me:read', 'me:privacy']);
    expect(v.prechecked).toEqual([]);
    expect(v.withheld).toBe(1);
  });

  it('pre-ticks only the scopes this client was allowed before', async () => {
    const v = await prepareConsent(
      db({
        grantedAt: new Date(),
        redirectUri: 'cursor://anysphere/cb',
        revokedAt: null,
        scope: 'me:read me:privacy',
      }),
      user,
      pending({ scopes: ['me:read', 'me:write', 'me:privacy'] }) as never,
      {},
    );
    expect(v.kind === 'render' && v.offered).toEqual(['me:read', 'me:write', 'me:privacy']);
    expect(v.kind === 'render' && v.prechecked).toEqual(['me:read']);
  });

  it('a remembered consent never skips the screen for custom-scheme or loopback redirects (F4)', async () => {
    const consent = (redirectUri: string) => ({
      grantedAt: new Date(),
      redirectUri,
      revokedAt: null,
      scope: 'me:read',
    });
    for (const uri of [
      'cursor://anysphere/cb',
      'http://127.0.0.1:4455/cb',
      'http://[::1]:4455/cb',
    ]) {
      const v = await prepareConsent(
        db(consent(uri)),
        user,
        pending({ redirectUri: uri, scopes: ['me:read'] }) as never,
        {},
      );
      expect(v.kind).toBe('render');
    }
  });

  it('a remembered https consent only informs: GET never approves, the screen always renders', async () => {
    const consent = {
      grantedAt: new Date(),
      redirectUri: 'https://c.example/cb',
      revokedAt: null,
      scope: 'me:read',
    };
    const mutating = vi.fn();
    const base = db(consent) as unknown as Record<string, unknown>;
    const spy = new Proxy(base, {
      get: (t, k) =>
        k === '$transaction' || k === 'oAuthAuthorizationRequest' || k === 'oAuthAuthorizationCode'
          ? mutating
          : t[k as string],
    });
    const v = await prepareConsent(
      spy as never,
      user,
      pending({ redirectUri: 'https://c.example/cb', scopes: ['me:read'] }) as never,
    );
    expect(v.kind).toBe('render');
    if (v.kind === 'render') {
      expect(v.remembered).toEqual(['me:read']);
    }
    expect(mutating).not.toHaveBeenCalled();
  });

  it('an https IP-literal redirect is never remembered, and expired consent is ignored', async () => {
    const mk = (redirectUri: string, grantedAt: Date) => ({
      grantedAt,
      redirectUri,
      revokedAt: null,
      scope: 'me:read',
    });
    const ip = await prepareConsent(
      db(mk('https://127.0.0.1/cb', new Date())),
      user,
      pending({ redirectUri: 'https://127.0.0.1/cb', scopes: ['me:read'] }) as never,
    );
    expect(ip.kind === 'render' && ip.remembered).toEqual([]);
    const old = await prepareConsent(
      db(mk('https://c.example/cb', new Date(Date.now() - 91 * 86_400_000))),
      user,
      pending({ redirectUri: 'https://c.example/cb', scopes: ['me:read'] }) as never,
    );
    expect(old.kind === 'render' && old.remembered).toEqual([]);
  });

  it('displayClientName strips bidi/zero-width characters and caps the length', () => {
    expect(displayClientName('Cl\u202Eaude\u200B   Code')).toBe('Claude Code');
    expect(displayClientName('x'.repeat(500)).length).toBeLessThanOrEqual(100);
    expect(displayClientName('')).toBe('Unnamed application');
  });

  it('a remembered consent never covers a step-up scope', async () => {
    const v = await prepareConsent(
      db({
        grantedAt: new Date(),
        redirectUri: 'https://c.example/cb',
        revokedAt: null,
        scope: 'me:read me:privacy',
      }),
      user,
      pending({ redirectUri: 'https://c.example/cb', scopes: ['me:privacy'] }) as never,
      {},
    );
    expect(v.kind).toBe('render');
    if (v.kind === 'render') {
      expect(v.prechecked).toEqual([]);
    }
  });
});

describe('groupConnections', () => {
  it('merges consents and families per client, newest use first', () => {
    const t = (d: string) => new Date(d);
    const parse = (s: string) => SCOPES.filter((x) => s.split(' ').includes(x));
    const out = groupConnections(
      [
        { clientId: 'a', grantedAt: t('2026-01-01'), scope: 'me:read' },
        { clientId: 'b', grantedAt: t('2026-02-01'), scope: 'me:read' },
      ],
      [
        {
          clientId: 'a',
          familyId: 'f1',
          issuedAt: t('2026-01-02'),
          lastUsedAt: t('2026-03-01'),
          scope: 'me:read me:privacy',
        },
        {
          clientId: 'z',
          familyId: 'f2',
          issuedAt: t('2026-01-02'),
          lastUsedAt: null,
          scope: 'me:read',
        },
      ],
      new Map([
        ['a', 'Alpha'],
        ['b', 'Beta'],
      ]),
      parse,
    );
    expect(out.map((c) => c.clientName)).toEqual(['Alpha', 'Beta', 'Unknown client']);
    expect(out[0]?.scopes).toEqual(['me:read', 'me:privacy']);
    expect(out[0]?.lastUsedAt).toEqual(t('2026-03-01'));
  });
});

describe('describeRedirect (consent page destination)', () => {
  it.each([
    [
      'cursor://anysphere.cursor-retrieval/oauth/cb',
      'cursor://anysphere.cursor-retrieval/oauth/cb',
      'custom',
    ],
    ['cursor://callback', 'cursor://callback', 'custom'],
    ['vscode:x/cb', 'vscode:x/cb', 'custom'],
    ['com.example.app:/oauth2/cb', 'com.example.app:/oauth2/cb', 'custom'],
    ['com.example.app://auth/cb', 'com.example.app://auth/cb', 'custom'],
    ['https://app.example.com/cb', 'app.example.com', 'https'],
    ['http://127.0.0.1:8123/cb', '127.0.0.1:8123', 'loopback'],
  ])('%s is shown as %s (%s)', (uri, shown, kind) => {
    const d = describeRedirect(uri);
    expect(d.value).toBe(shown);
    expect(d.kind).toBe(kind);
    expect(d.truncated).toBe(false);
    expect(d.kindLabel.length).toBeGreaterThan(0);
  });

  it('never invents an authority for an opaque custom URI', () => {
    expect(describeRedirect('vscode:x/cb').value).not.toContain('//');
  });

  it('truncates a long custom redirect keeping head and tail', () => {
    const uri = `com.example.app://host/${'a'.repeat(300)}END`;
    const d = describeRedirect(uri);
    expect(d.truncated).toBe(true);
    expect(d.value.startsWith('com.example.app://host/')).toBe(true);
    expect(d.value.endsWith('END')).toBe(true);
    expect([...d.value].length).toBeLessThanOrEqual(120);
  });

  it('labels an unparseable value rather than echoing a guess', () => {
    const d = describeRedirect('javascript:alert(1)');
    expect(d.kind).toBeNull();
    expect(d.value).toBe('');
  });
});
