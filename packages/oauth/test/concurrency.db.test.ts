// NEVER run this against a production (or any shared) database: it creates and DELETES
// rows by broad predicates. CI's throwaway timescale service container is the only
// intended target.
// DB-gated concurrency tests for the OAuth core, against REAL Postgres (task M24).
//
// The in-memory FakeDb runs transactions one at a time, so it cannot show what READ
// COMMITTED row locking does when several requests race. These tests do. Skipped unless
// RUN_DB_TESTS=1 and DATABASE_URL points at a database with the `mcp_oauth` migration
// applied (the `db-tests` CI job runs `bun run db:deploy` first):
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/concurrency.db.test.ts

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { approveAuthorizationRequest, startAuthorization } from '../src/authorize';
import {
  approveConfirmation,
  consumeConfirmation,
  createConfirmation,
  hashCanonicalArgs,
} from '../src/confirmations';
import { revokeConsent } from '../src/consent';
import { sha256Base64Url } from '../src/crypto';
import { OAuthError } from '../src/errors';
import { listActiveFamilies, revokeFamily } from '../src/revocation';
import {
  exchangeAuthorizationCode,
  MAX_LIVE_FAMILIES_PER_USER_CLIENT,
  refreshTokens,
  revokeToken,
  type TokenDeps,
  type TokenResponse,
  verifyAccessToken,
} from '../src/tokens';
import { ISSUER, makeKeyPair, RESOURCE } from './helpers';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

const REDIRECT = 'https://app.example.com/callback';
const VERIFIER = 'v'.repeat(64);
const N = 8;

describe.skipIf(!RUN_DB_TESTS)('oauth core under concurrency (real Postgres)', () => {
  let db: PrismaClient;
  let deps: TokenDeps;
  let userId: string;
  let clientId: string;
  const suffix = Math.random().toString(36).slice(2, 10);

  beforeAll(async () => {
    db = createClient(DATABASE_URL as string);
    const keyPair = await makeKeyPair();
    deps = { githubAllowedOrgSet: false, issuer: ISSUER, keyPair, resource: RESOURCE };
    const user = await db.user.create({
      data: { displayName: 'oauth concurrency', githubLogin: `m24-oauth-${suffix}` },
    });
    userId = user.id;
    const client = await db.oAuthClient.create({
      data: {
        clientName: `m24 concurrency ${suffix}`,
        grantTypes: ['authorization_code', 'refresh_token'],
        redirectUris: [REDIRECT],
      },
    });
    clientId = client.id;
  });

  afterAll(async () => {
    try {
      // Audit rows reference the user; leave the (uniquely named) rows if they cannot go.
      await db.oAuthClient.deleteMany({ where: { id: clientId } });
      await db.user.deleteMany({ where: { id: userId } });
    } catch {
      // the target database is disposable
    }
    await db.$disconnect();
  });

  /** authorize + web consent, returning a fresh single-use code. */
  async function freshCode(
    scope = 'me:read',
    who: { userId: string; clientId: string } = { clientId, userId },
  ): Promise<string> {
    const started = await startAuthorization(
      db,
      {
        client_id: who.clientId,
        code_challenge: await sha256Base64Url(VERIFIER),
        code_challenge_method: 'S256',
        redirect_uri: REDIRECT,
        resource: RESOURCE,
        response_type: 'code',
        scope,
        state: 's',
      },
      { issuer: ISSUER, resource: RESOURCE },
    );
    if (started.kind !== 'ok') {
      throw new Error(`authorize failed: ${JSON.stringify(started)}`);
    }
    const approved = await approveAuthorizationRequest(db, {
      consentNonce: started.consentNonce,
      grantedScopes: scope.split(' ') as never,
      issuer: ISSUER,
      requestId: started.requestId,
      userId: who.userId,
    });
    return new URL(approved.redirectUrl).searchParams.get('code') as string;
  }

  const redeem = (code: string, as: string = clientId) =>
    exchangeAuthorizationCode(db, deps, {
      clientId: as,
      code,
      codeVerifier: VERIFIER,
      redirectUri: REDIRECT,
      resource: RESOURCE,
    });

  const settle = <T>(promises: Promise<T>[]) => Promise.allSettled(promises);

  const alive = async (t: TokenResponse): Promise<boolean> => {
    try {
      await verifyAccessToken(db, t.access_token, {
        audience: RESOURCE,
        issuer: ISSUER,
        keys: [deps.keyPair],
      });
      return true;
    } catch {
      return false;
    }
  };

  it('a code redeemed by N racing requests yields tokens exactly once', async () => {
    const code = await freshCode();
    const results = await settle(Array.from({ length: N }, () => redeem(code)));
    const ok = results.filter(
      (r): r is PromiseFulfilledResult<TokenResponse> => r.status === 'fulfilled',
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(ok).toHaveLength(1);
    expect(failed).toHaveLength(N - 1);
    for (const f of failed) {
      expect(f.reason, String(f.reason)).toBeInstanceOf(OAuthError);
      expect((f.reason as OAuthError).code).toBe('invalid_grant');
    }
    const audits = await db.auditLog.count({
      where: { action: 'MCP_TOKEN_REUSE_DETECTED', actorUserId: userId },
    });
    expect(audits).toBeGreaterThanOrEqual(1);
  });

  // FINDING M24-06 (low): exchangeAuthorizationCode (packages/oauth/src/tokens.ts)
  // redeems the code in ONE transaction and mints the token pair in a SECOND one. When two
  // parties race the same code, the loser's family revocation (codes.ts reuse(),
  // revokeFamilyRows) commits BEFORE the winner has inserted its rows, so it revokes
  // nothing and the winner's tokens come out live although a replay was detected and
  // audited (measured against Postgres 16: 59 of 60 two-party races leave the winner's
  // token valid). The design (1.7: "a replayed code revokes the family") holds only when the
  // replay arrives after the winner finished minting. Exploiting it needs the code AND the
  // PKCE verifier, hence low.
  it('FINDING M24-06: after a concurrent replay NO token minted from that code is live', async () => {
    const survivors: boolean[] = [];
    for (let round = 0; round < 5; round++) {
      const code = await freshCode();
      const results = await settle([redeem(code), redeem(code)]);
      const winner = results.find(
        (r): r is PromiseFulfilledResult<TokenResponse> => r.status === 'fulfilled',
      );
      expect(winner).toBeDefined();
      survivors.push(await alive((winner as PromiseFulfilledResult<TokenResponse>).value));
    }
    expect(survivors.some(Boolean), `winner tokens alive per round: ${survivors}`).toBe(false);
  });

  it('strict rotation: N racing refreshes of one token yield at most one child and then a dead family', async () => {
    const first = await redeem(await freshCode());
    const results = await settle(
      Array.from({ length: N }, () =>
        refreshTokens(db, deps, { clientId, refreshToken: first.refresh_token as string }),
      ),
    );
    const ok = results.filter(
      (r): r is PromiseFulfilledResult<TokenResponse> => r.status === 'fulfilled',
    );
    const failed = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    for (const f of failed) {
      // a lost race is invalid_grant; a deadlock, unique violation or serialization failure is a bug
      expect(f.reason, String(f.reason)).toBeInstanceOf(OAuthError);
      expect((f.reason as OAuthError).code).toBe('invalid_grant');
    }
    expect(ok).toHaveLength(1);
    // The losers presented a rotated token: the whole family, the winner's child included,
    // is revoked and alerted on. Nothing minted from this parent is alive.
    const winner = (ok[0] as PromiseFulfilledResult<TokenResponse>).value;
    expect(await alive(winner)).toBe(false);
    expect(await alive(first)).toBe(false);
    await expect(
      refreshTokens(db, deps, {
        clientId,
        refreshToken: winner.refresh_token as string,
      }),
    ).rejects.toBeInstanceOf(OAuthError);
  });

  // X6 (REVIEW-final): under the old 30 s sibling window an attacker replaying a stolen
  // R1 right after the victim rotated it got a live branch. Strict rotation: the replay
  // kills the family, the victim's branch included, and an alert-grade row is written.
  it('X6: a stolen rotated refresh token replayed by an attacker revokes the victim too', async () => {
    const r1 = await redeem(await freshCode());
    const victim = await refreshTokens(db, deps, {
      clientId,
      refreshToken: r1.refresh_token as string,
    });
    const before = await db.auditLog.count({
      where: { action: 'MCP_TOKEN_REUSE_DETECTED', actorUserId: userId },
    });
    const replay = refreshTokens(db, deps, {
      clientId,
      refreshToken: r1.refresh_token as string,
    });
    await expect(replay).rejects.toMatchObject({ code: 'invalid_grant' });
    expect(await alive(victim)).toBe(false);
    expect(
      await db.auditLog.count({
        where: { action: 'MCP_TOKEN_REUSE_DETECTED', actorUserId: userId },
      }),
    ).toBe(before + 1);
    await expect(
      refreshTokens(db, deps, { clientId, refreshToken: victim.refresh_token as string }),
    ).rejects.toMatchObject({ code: 'invalid_grant' });
  });

  it('a refresh racing a revocation cannot leave a working token behind', async () => {
    for (let round = 0; round < 3; round++) {
      const first = await redeem(await freshCode());
      const [refreshed] = await Promise.all([
        settle([
          refreshTokens(db, deps, { clientId, refreshToken: first.refresh_token as string }),
          refreshTokens(db, deps, { clientId, refreshToken: first.refresh_token as string }),
          refreshTokens(db, deps, { clientId, refreshToken: first.refresh_token as string }),
        ]),
        revokeToken(db, {
          audience: RESOURCE,
          clientId,
          issuer: ISSUER,
          keys: [deps.keyPair],
          token: first.refresh_token as string,
        }),
      ]);
      const minted = refreshed
        .filter((r): r is PromiseFulfilledResult<TokenResponse> => r.status === 'fulfilled')
        .map((r) => r.value);
      for (const t of [first, ...minted]) {
        expect(await alive(t), `round ${round}: a token survived the revocation`).toBe(false);
        await expect(
          refreshTokens(db, deps, { clientId, refreshToken: t.refresh_token as string }),
        ).rejects.toBeInstanceOf(OAuthError);
      }
    }
  });

  it('revoking a connection while it refreshes revokes the new row and the consent too', async () => {
    const first = await redeem(await freshCode());
    const family = (await listActiveFamilies(db, userId)).find((f) => f.clientId === clientId);
    const familyId = family?.familyId as string;
    // Other tests share this client; only the family under test may keep the consent alive.
    await db.oAuthToken.deleteMany({ where: { clientId, familyId: { not: familyId } } });

    let minted: () => void = () => {};
    const hasMinted = new Promise<void>((resolve) => {
      minted = resolve;
    });
    // A refresh that has written its rows but not committed when the revoke arrives.
    const refresh = db.$transaction(async (tx) => {
      await refreshTokens(tx, deps, { clientId, refreshToken: first.refresh_token as string });
      minted();
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    await hasMinted;
    const revoked = revokeFamily(db, { familyId, userId });
    await refresh;
    expect(await revoked).toBe(true);

    expect(await db.oAuthToken.count({ where: { familyId, revokedAt: null } })).toBe(0);
    expect((await listActiveFamilies(db, userId)).some((f) => f.familyId === familyId)).toBe(false);
    const consent = await db.oAuthConsent.findUniqueOrThrow({
      where: { userId_clientId: { clientId, userId } },
    });
    expect(consent.revokedAt).not.toBeNull();
  });

  it('a confirmation is consumed exactly once by N racing consumers; the losers get null', async () => {
    const argsHash = await hashCanonicalArgs({ a: 1 });
    const base = {
      argsHash,
      clientId,
      familyId: crypto.randomUUID(),
      tool: 'me_update_profile',
      userId,
    };
    const created = await createConfirmation(db, {
      ...base,
      mcpSessionId: 'sess-1',
      summary: { tool: 'me_update_profile' },
      tier: 1,
    });
    const results = await Promise.all(
      Array.from({ length: N }, () =>
        consumeConfirmation(db, { ...base, mcpSessionId: 'sess-1', token: created.token }),
      ),
    );
    expect(results.filter((r) => r !== null)).toHaveLength(1);
  });

  it('a tier-2 approval is applied once under racing approvals, and only an approved row consumes', async () => {
    const argsHash = await hashCanonicalArgs({ a: 2 });
    const base = {
      argsHash,
      clientId,
      familyId: crypto.randomUUID(),
      tool: 'admin_set_org_role',
      userId,
    };
    const created = await createConfirmation(db, {
      ...base,
      mcpSessionId: 'sess-2',
      summary: {},
      tier: 2,
    });
    const row = await db.oAuthConfirmation.findUniqueOrThrow({ where: { id: created.id } });
    // not approved: nobody can consume it, however many try at once
    const early = await Promise.all(
      Array.from({ length: N }, () =>
        consumeConfirmation(db, { ...base, mcpSessionId: 'sess-2', token: created.token }),
      ),
    );
    expect(early.every((r) => r === null)).toBe(true);

    const approvals = await settle(
      Array.from({ length: N }, () =>
        approveConfirmation(db, {
          approvalNonce: row.approvalNonce as string,
          id: created.id,
          userId,
        }),
      ),
    );
    expect(approvals.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const winners = await Promise.all(
      Array.from({ length: N }, () =>
        consumeConfirmation(db, { ...base, mcpSessionId: 'sess-2', token: created.token }),
      ),
    );
    expect(winners.filter((r) => r !== null)).toHaveLength(1);
  });

  it('m1: consuming without an mcp session id does not throw (no NUL sentinel) and matches only unbound rows', async () => {
    const argsHash = await hashCanonicalArgs({ a: 3 });
    const base = {
      argsHash,
      clientId,
      familyId: crypto.randomUUID(),
      tool: 'me_update_profile',
      userId,
    };
    const bound = await createConfirmation(db, {
      ...base,
      mcpSessionId: 'sess-x',
      summary: {},
      tier: 1,
    });
    expect(await consumeConfirmation(db, { ...base, token: bound.token })).toBeNull();
    const unbound = await createConfirmation(db, { ...base, summary: {}, tier: 1 });
    expect(await consumeConfirmation(db, { ...base, token: unbound.token })).not.toBeNull();
  });

  // M1 (docs/mcp/REVIEW-db.md): a code exchange racing revokeConsent must never leave
  // a live access token behind a revoked consent.
  const liveAccessRows = () =>
    db.oAuthToken.count({
      where: { clientId, kind: 'ACCESS', revokedAt: null, userId },
    });

  it('M1: an exchange that starts behind an in-flight consent revocation mints nothing', async () => {
    await db.oAuthToken.updateMany({
      data: { revokedAt: new Date(), revokedReason: 'test_reset' },
      where: { clientId, userId },
    });
    const code = await freshCode();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let revokerHoldsRow: () => void = () => undefined;
    const holding = new Promise<void>((r) => {
      revokerHoldsRow = r;
    });
    const revoker = db.$transaction(
      async (tx) => {
        await tx.oAuthConsent.updateMany({
          data: { revokedAt: new Date() },
          where: { clientId, revokedAt: null, userId },
        });
        revokerHoldsRow();
        await gate;
        await tx.oAuthToken.updateMany({
          data: { revokedAt: new Date(), revokedReason: 'consent_revoked' },
          where: { clientId, revokedAt: null, userId },
        });
      },
      { timeout: 30_000 },
    );
    await holding;
    const exchange = settle([redeem(code)]);
    await new Promise((r) => setTimeout(r, 400)); // the exchange is parked on the row lock
    release();
    await revoker;
    const [res] = await exchange;
    expect(res?.status).toBe('rejected');
    expect(await liveAccessRows()).toBe(0);
  }, 30_000);

  it('M1: exchange racing revokeConsent never leaves a live token (randomised rounds)', async () => {
    for (let round = 0; round < 12; round++) {
      await db.oAuthToken.updateMany({
        data: { revokedAt: new Date(), revokedReason: 'test_reset' },
        where: { clientId, userId },
      });
      const code = await freshCode();
      const jitter = round % 3 === 0 ? 0 : (round % 3) * 4;
      await settle([
        redeem(code),
        new Promise<void>((r) => setTimeout(r, jitter)).then(() =>
          revokeConsent(db, { clientId, userId }),
        ),
      ] as Promise<unknown>[]);
      const consent = await db.oAuthConsent.findUniqueOrThrow({
        where: { userId_clientId: { clientId, userId } },
      });
      expect(consent.revokedAt, `round ${round}`).not.toBeNull();
      expect(await liveAccessRows(), `round ${round}`).toBe(0);
    }
  }, 60_000);

  it('family cap: N racing exchanges for one (user, client) never leave more than the cap live', async () => {
    const capUser = await db.user.create({
      data: { displayName: 'cap user', githubLogin: `m24-cap-${suffix}` },
    });
    const who = { clientId, userId: capUser.id };
    const cap = MAX_LIVE_FAMILIES_PER_USER_CLIENT;
    try {
      const liveFamilies = async () =>
        (
          await db.oAuthToken.findMany({
            distinct: ['familyId'],
            where: {
              clientId,
              expiresAt: { gt: new Date() },
              kind: 'REFRESH',
              revokedAt: null,
              usedAt: null,
              userId: capUser.id,
            },
          })
        ).length;
      // Fill to one below the cap sequentially, then race 2*cap more.
      for (let i = 0; i < cap - 1; i++) {
        await redeem(await freshCode('me:read', who));
      }
      expect(await liveFamilies()).toBe(cap - 1);
      const codes: string[] = [];
      for (let i = 0; i < 2 * cap; i++) {
        codes.push(await freshCode('me:read', who));
      }
      const results = await settle(codes.map((c) => redeem(c)));
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);
      expect(await liveFamilies()).toBe(cap);
      const evicted = await db.oAuthToken.findMany({
        distinct: ['familyId'],
        where: { revokedReason: 'family_cap', userId: capUser.id },
      });
      expect(evicted).toHaveLength(cap - 1 + 2 * cap - cap);
    } finally {
      await db.oAuthToken.deleteMany({ where: { userId: capUser.id } }).catch(() => {});
    }
  }, 60_000);
});
