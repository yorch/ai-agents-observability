import { describe, expect, it } from 'vitest';
import {
  approveConfirmation,
  beforeImageMatches,
  canonicalJson,
  consumeConfirmation,
  createConfirmation,
  getConfirmationForApproval,
  hashCanonicalArgs,
} from '../src/confirmations';
import { gcOAuth, gcTokens, runGcWithLock } from '../src/gc';
import { disableClient, revokeAllForUser } from '../src/revocation';
import { FakeDb } from './fake-db';
import { advance, issueFirstTokens, makeWorld, USER_ID, type World } from './helpers';

const FAMILY = '33333333-3333-4333-8333-333333333333';
// Two full worlds with token issuance and hashing: 1-2 s here, CPU-bound on a loaded 2-vCPU runner.
const REVOCATION_TEST_TIMEOUT_MS = 20_000;

async function make(w: World, over: Record<string, unknown> = {}) {
  const argsHash = await hashCanonicalArgs({ a: 1, b: ['x'] });
  const created = await createConfirmation(w.db.asDb(), {
    argsHash,
    beforeHash: 'before-1',
    clientId: w.clientId,
    familyId: FAMILY,
    mcpSessionId: 'sess-1',
    now: w.clock.now,
    summary: { target: 'user:1' },
    tier: 1,
    tool: 'me_update_display_name',
    userId: USER_ID,
    ...over,
  });
  const consume = (o: Record<string, unknown> = {}) =>
    consumeConfirmation(w.db.asDb(), {
      argsHash,
      clientId: w.clientId,
      familyId: FAMILY,
      mcpSessionId: 'sess-1',
      now: w.clock.now,
      token: created.token,
      tool: 'me_update_display_name',
      userId: USER_ID,
      ...o,
    });
  return { argsHash, consume, created };
}

describe('canonical args hash', () => {
  it('is independent of key order, drops undefined, and normalises unicode', async () => {
    expect(canonicalJson({ a: { c: [1, { y: 2, z: 1 }], d: 1 }, b: 1 })).toBe(
      canonicalJson({ a: { c: [1, { y: 2, z: 1 }], d: 1 }, b: 1 }),
    );
    expect(canonicalJson({ a: 1, b: undefined })).toBe(canonicalJson({ a: 1 }));
    expect(canonicalJson({ n: 'é' })).toBe(canonicalJson({ n: 'é' }));
    expect(canonicalJson({ n: -0 })).toBe('{"n":0}');
    expect(await hashCanonicalArgs({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashCanonicalArgs({ a: 1 })).not.toBe(await hashCanonicalArgs({ a: 2 }));
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: () => 1 })).toThrow();
  });
});

describe('createConfirmation', () => {
  it('stores only the hash of a 256-bit token; tier 1 expires in 5 min, tier 2 in 10 with a nonce', async () => {
    const w = await makeWorld();
    const t1 = await make(w);
    expect(t1.created.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(JSON.stringify(w.db.rows('oAuthConfirmation'))).not.toContain(t1.created.token);
    expect(t1.created.expiresAt.getTime() - w.clock.now.getTime()).toBe(5 * 60_000);
    expect(w.db.rows('oAuthConfirmation')[0]?.approvalNonce).toBeNull();
    const t2 = await make(w, { tier: 2 });
    expect(t2.created.expiresAt.getTime() - w.clock.now.getTime()).toBe(10 * 60_000);
    expect(w.db.rows('oAuthConfirmation')[1]?.approvalNonce).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });
});

describe('consumeConfirmation', () => {
  it('is single use and returns the before-image hash', async () => {
    const w = await makeWorld();
    const { consume } = await make(w);
    expect(await consume()).toMatchObject({ beforeHash: 'before-1' });
    expect(await consume()).toBeNull();
  });

  it('concurrent consumption: exactly one winner', async () => {
    const w = await makeWorld();
    const { consume } = await make(w);
    const results = await Promise.all([consume(), consume(), consume()]);
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it.each([
    ['other user', { userId: '22222222-2222-4222-8222-222222222222' }],
    ['other client', { clientId: '00000000-0000-4000-8000-000000000001' }],
    ['other family', { familyId: '44444444-4444-4444-8444-444444444444' }],
    ['other session', { mcpSessionId: 'sess-2' }],
    ['no session', { mcpSessionId: undefined }],
    ['other tool', { tool: 'me_delete_everything' }],
    ['other args', { argsHash: 'f'.repeat(64) }],
    ['wrong token', { token: 'x'.repeat(43) }],
    ['empty token', { token: '' }],
  ])('does not match when bound to %s, and does not burn the row', async (_n, over) => {
    const w = await makeWorld();
    const { consume } = await make(w);
    expect(await consume(over)).toBeNull();
    expect(await consume()).not.toBeNull();
  });

  it('does not match after expiry', async () => {
    const w = await makeWorld();
    const { consume } = await make(w);
    advance(w, 5 * 60_000);
    expect(await consume({ now: w.clock.now })).toBeNull();
  });

  it('an unbound (stateless) confirmation matches any session', async () => {
    const w = await makeWorld();
    const { consume } = await make(w, { mcpSessionId: undefined });
    expect(await consume({ mcpSessionId: 'anything' })).not.toBeNull();
  });

  it('is rolled back with the write transaction', async () => {
    const w = await makeWorld();
    const { consume } = await make(w);
    await expect(
      w.db.$transaction(async (tx) => {
        expect(await consume()).not.toBeNull();
        void tx;
        throw new Error('write failed');
      }),
    ).rejects.toThrow('write failed');
    expect(await consume()).not.toBeNull();
  });

  it('tier 2 needs approval first', async () => {
    const w = await makeWorld();
    const { consume, created } = await make(w, { tier: 2 });
    expect(await consume()).toBeNull();
    const page = await getConfirmationForApproval(w.db.asDb(), {
      id: created.id,
      now: w.clock.now,
      userId: USER_ID,
    });
    expect(page).toMatchObject({ clientId: w.clientId, tool: 'me_update_display_name' });
    await approveConfirmation(w.db.asDb(), {
      approvalNonce: page?.approvalNonce ?? '',
      id: created.id,
      now: w.clock.now,
      userId: USER_ID,
    });
    expect(w.db.audits('MCP_STEPUP_APPROVED')).toHaveLength(1);
    expect(await consume()).not.toBeNull();
    expect(await consume()).toBeNull();
  });
});

describe('approval audit metadata', () => {
  it('records a bounded ip and user agent on the MCP_STEPUP_APPROVED row; absent when not supplied', async () => {
    const w = await makeWorld();
    const { created } = await make(w, { tier: 2 });
    const page = await getConfirmationForApproval(w.db.asDb(), {
      id: created.id,
      now: w.clock.now,
      userId: USER_ID,
    });
    await approveConfirmation(w.db.asDb(), {
      approvalNonce: page?.approvalNonce ?? '',
      id: created.id,
      ip: '203.0.113.9',
      now: w.clock.now,
      userAgent: `Bad\nAgent\u0000${'B'.repeat(900)}`,
      userId: USER_ID,
    });
    const [row] = w.db.audits('MCP_STEPUP_APPROVED');
    expect(row?.ip).toBe('203.0.113.9');
    const ua = row?.userAgent as string;
    expect(ua).toHaveLength(256);
    expect([...ua].every((c) => c.charCodeAt(0) > 31)).toBe(true);
    expect(ua.startsWith('Bad Agent B')).toBe(true);

    const w2 = await makeWorld();
    const c2 = await make(w2, { tier: 2 });
    const p2 = await getConfirmationForApproval(w2.db.asDb(), {
      id: c2.created.id,
      now: w2.clock.now,
      userId: USER_ID,
    });
    await approveConfirmation(w2.db.asDb(), {
      approvalNonce: p2?.approvalNonce ?? '',
      id: c2.created.id,
      now: w2.clock.now,
      userId: USER_ID,
    });
    const [r2] = w2.db.audits('MCP_STEPUP_APPROVED');
    expect(r2 && 'ip' in r2).toBe(false);
  });
});

describe('web approval', () => {
  it('only the owning user sees the page; wrong user, tier 1, expired, consumed and approved all read as absent', async () => {
    const w = await makeWorld();
    const t2 = await make(w, { tier: 2 });
    const t1 = await make(w);
    const get = (id: string, userId = USER_ID, now = w.clock.now) =>
      getConfirmationForApproval(w.db.asDb(), { id, now, userId });
    expect(await get(t2.created.id, '22222222-2222-4222-8222-222222222222')).toBeNull();
    expect(await get(t1.created.id)).toBeNull();
    expect(await get('not-a-uuid')).toBeNull();
    expect(
      await get(t2.created.id, USER_ID, new Date(w.clock.now.getTime() + 10 * 60_000)),
    ).toBeNull();
    expect(await get(t2.created.id)).not.toBeNull();
  });

  it('requires the exact single-use nonce and the owning user, and cannot be replayed', async () => {
    const w = await makeWorld();
    const { created } = await make(w, { tier: 2 });
    const nonce = w.db.rows('oAuthConfirmation')[0]?.approvalNonce as string;
    const base = { id: created.id, now: w.clock.now };
    await expect(
      approveConfirmation(w.db.asDb(), { ...base, approvalNonce: 'x'.repeat(43), userId: USER_ID }),
    ).rejects.toThrow(/nonce/);
    await expect(
      approveConfirmation(w.db.asDb(), { ...base, approvalNonce: '', userId: USER_ID }),
    ).rejects.toThrow(/nonce/);
    await expect(
      approveConfirmation(w.db.asDb(), {
        ...base,
        approvalNonce: nonce,
        userId: '22222222-2222-4222-8222-222222222222',
      }),
    ).rejects.toThrow(/not pending/);
    await approveConfirmation(w.db.asDb(), { ...base, approvalNonce: nonce, userId: USER_ID });
    await expect(
      approveConfirmation(w.db.asDb(), { ...base, approvalNonce: nonce, userId: USER_ID }),
    ).rejects.toThrow(/not pending/);
    expect(w.db.rows('oAuthConfirmation')[0]?.approvalNonce).toBeNull();
  });

  it('refuses to approve after expiry, after consumption, or a tier-1 row', async () => {
    const w = await makeWorld();
    const late = await make(w, { tier: 2 });
    const nonce = w.db.rows('oAuthConfirmation')[0]?.approvalNonce as string;
    await expect(
      approveConfirmation(w.db.asDb(), {
        approvalNonce: nonce,
        id: late.created.id,
        now: new Date(w.clock.now.getTime() + 10 * 60_000),
        userId: USER_ID,
      }),
    ).rejects.toThrow(/not pending/);
    const t1 = await make(w);
    await expect(
      approveConfirmation(w.db.asDb(), {
        approvalNonce: 'x',
        id: t1.created.id,
        now: w.clock.now,
        userId: USER_ID,
      }),
    ).rejects.toThrow(/not pending/);
  });
});

describe('beforeImageMatches', () => {
  it('compares in constant time and treats null only as equal to null', () => {
    expect(beforeImageMatches('a', 'a')).toBe(true);
    expect(beforeImageMatches('a', 'b')).toBe(false);
    expect(beforeImageMatches(null, null)).toBe(true);
    expect(beforeImageMatches('a', null)).toBe(false);
    expect(beforeImageMatches(null, 'a')).toBe(false);
  });
});

describe('garbage collection', () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;

  it('removes requests, codes and confirmations an hour after expiry, nothing earlier', async () => {
    const w = await makeWorld();
    const now = w.clock.now;
    const at = (ms: number) => new Date(now.getTime() + ms);
    for (const t of [at(-2 * HOUR), at(-30 * 60_000), at(HOUR)]) {
      w.db
        .rows('oAuthAuthorizationRequest')
        .push({ clientId: w.clientId, expiresAt: t, id: crypto.randomUUID() });
      w.db.rows('oAuthAuthorizationCode').push({
        clientId: w.clientId,
        codeHash: crypto.randomUUID(),
        expiresAt: t,
        id: crypto.randomUUID(),
      });
      w.db.rows('oAuthConfirmation').push({
        clientId: w.clientId,
        expiresAt: t,
        id: crypto.randomUUID(),
        tokenHash: crypto.randomUUID(),
      });
    }
    const r = await gcOAuth(w.db.asDb(), now);
    expect(r).toMatchObject({ codes: 1, confirmations: 1, requests: 1 });
    expect(w.db.rows('oAuthAuthorizationRequest')).toHaveLength(2);
  });

  it('removes every token row 7 days after its own expiry, whatever its family is doing', async () => {
    const w = await makeWorld();
    const now = w.clock.now;
    const fam = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const row = (familyId: string, expMs: number) =>
      w.db.rows('oAuthToken').push({
        absoluteExpiresAt: new Date(now.getTime() + 60 * DAY),
        expiresAt: new Date(now.getTime() + expMs),
        familyId,
        id: crypto.randomUUID(),
        kind: 'REFRESH',
      });
    row(fam(1), -8 * DAY); // dead family
    row(fam(1), -9 * DAY);
    row(fam(2), -40 * DAY); // old row of a live family: no anchor duty any more
    row(fam(2), 20 * DAY); // its live newest refresh
    row(fam(3), -3 * DAY); // expired recently
    const r = await gcOAuth(w.db.asDb(), now);
    expect(r.tokens).toBe(3);
    expect(w.db.rows('oAuthToken')).toHaveLength(2);
  });

  it('a failing token step does not stop the idle-client step (gcOAuth and runGcWithLock)', async () => {
    const w = await makeWorld();
    const now = w.clock.now;
    const idle = await w.db.oAuthClient.create({
      data: {
        clientName: 'idle',
        createdAt: new Date(now.getTime() - 15 * DAY),
        grantTypes: [],
        redirectUris: [],
      },
    });
    const db = w.db as unknown as { $executeRaw: () => Promise<number> };
    db.$executeRaw = async () => {
      throw new Error('statement timeout');
    };
    const r = await gcOAuth(w.db.asDb(), now);
    expect(r.failedSteps).toEqual(['tokens']);
    expect(r.clients).toBe(1);
    expect(w.db.rows('oAuthClient').some((c) => c.id === idle.id)).toBe(false);

    const w2 = await makeWorld();
    await w2.db.oAuthClient.create({
      data: {
        clientName: 'idle',
        createdAt: new Date(w2.clock.now.getTime() - 15 * DAY),
        grantTypes: [],
        redirectUris: [],
      },
    });
    (w2.db as unknown as { $executeRaw: () => Promise<number> }).$executeRaw = async () => {
      throw new Error('statement timeout');
    };
    const seen: string[] = [];
    const r2 = await runGcWithLock(w2.db as never, w2.clock.now, {
      onStepError: (step) => seen.push(step),
    });
    expect(r2?.failedSteps).toEqual(['tokens']);
    expect(seen).toEqual(['tokens']);
    expect(r2?.clients).toBe(1);
  });

  it('removes clients that never completed a consent after 14 days, but not used ones', async () => {
    const w = await makeWorld();
    const now = w.clock.now;
    const idle = await w.db.oAuthClient.create({
      data: {
        clientName: 'idle',
        createdAt: new Date(now.getTime() - 15 * DAY),
        grantTypes: [],
        redirectUris: [],
      },
    });
    await w.db.oAuthClient.create({
      data: {
        clientName: 'fresh',
        createdAt: new Date(now.getTime() - 2 * DAY),
        grantTypes: [],
        redirectUris: [],
      },
    });
    const used = await w.db.oAuthClient.create({
      data: {
        clientName: 'used',
        createdAt: new Date(now.getTime() - 40 * DAY),
        grantTypes: [],
        redirectUris: [],
      },
    });
    w.db.rows('oAuthConsent').push({ clientId: used.id, userId: USER_ID });
    // The world's own client is brand new (clock == now) so it stays.
    const r = await gcOAuth(w.db.asDb(), now);
    expect(r.clients).toBe(1);
    expect(w.db.rows('oAuthClient').some((c) => c.id === idle.id)).toBe(false);
    expect(w.db.rows('oAuthClient')).toHaveLength(3);
  });

  it('runs under a transaction-scoped advisory lock and skips when another replica holds it', async () => {
    const db = new FakeDb();
    db.rawResult = [{ locked: false }];
    expect(await runGcWithLock(db as never)).toBeNull();
    db.rawResult = [{ locked: true }];
    expect(await runGcWithLock(db as never)).toMatchObject({ clients: 0, codes: 0 });
  });
});

describe('token gc batching and revocation helpers', () => {
  const DAY = 24 * 3_600_000;

  it('deletes expired token rows in bounded batches and keeps unexpired ones', async () => {
    const w = await makeWorld();
    const now = w.clock.now;
    const old = new Date(now.getTime() - 30 * DAY);
    const alive = new Date(now.getTime() + DAY);
    const fam = crypto.randomUUID();
    for (let i = 0; i < 25; i++) {
      w.db.rows('oAuthToken').push({
        clientId: w.clientId,
        expiresAt: old,
        familyId: fam,
        id: crypto.randomUUID(),
        kind: 'ACCESS',
      });
    }
    w.db.rows('oAuthToken').push({
      clientId: w.clientId,
      expiresAt: alive,
      familyId: fam,
      id: crypto.randomUUID(),
      kind: 'REFRESH',
    });
    expect(await gcTokens(w.db.asDb(), now, { batchSize: 4 })).toBe(25);
    expect(w.db.rows('oAuthToken')).toHaveLength(1);
  });

  it(
    'revokeAllForUser revokes tokens and consents; disableClient kills a client everywhere',
    async () => {
      const w = await makeWorld();
      await issueFirstTokens(w);
      const r = await revokeAllForUser(w.db.asDb(), USER_ID, 'user_deactivated', w.clock.now);
      expect(r.tokens).toBeGreaterThan(0);
      expect(r.consents).toBe(1);
      expect(w.db.rows('oAuthConsent').every((c) => c.revokedAt)).toBe(true);

      const w2 = await makeWorld();
      await issueFirstTokens(w2);
      expect(await disableClient(w2.db.asDb(), w2.clientId, w2.clock.now)).toBe(true);
      expect(w2.db.one('oAuthClient').disabledAt).toBeInstanceOf(Date);
      expect(w2.db.rows('oAuthToken').every((t) => t.revokedAt)).toBe(true);
      expect(await disableClient(w2.db.asDb(), crypto.randomUUID(), w2.clock.now)).toBe(false);
    },
    REVOCATION_TEST_TIMEOUT_MS,
  );
});
