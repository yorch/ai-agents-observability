// NEVER run this against a production (or any shared) database: it creates and deletes users.
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bun run --cwd packages/auth test:db

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { type CryptoKey, generateKeyPair, SignJWT } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setKeysForTesting } from '../src/keys';
import {
  accessTokenUser,
  endWebSessions,
  issueWebSession,
  RefreshTokenError,
  rotateRefreshToken,
} from '../src/tokens';

const issueRefreshToken = async (db: PrismaClient, userId: string) =>
  (await issueWebSession(db, userId)).refresh;

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN_DB_TESTS)('web sessions (real Postgres)', () => {
  let db: PrismaClient;
  let userId: string;
  let privateKey: CryptoKey;

  beforeAll(async () => {
    const keys = await generateKeyPair('EdDSA', { extractable: true });
    privateKey = keys.privateKey;
    setKeysForTesting(keys.privateKey, keys.publicKey);
    db = createClient(DATABASE_URL as string);
    userId = (await db.user.create({ data: { displayName: 'sessions-db-test' } })).id;
  });

  afterAll(async () => {
    await db.user.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  });

  it('leaves no live token when a sign-out races a refresh', async () => {
    for (let round = 0; round < 60; round++) {
      const token = await issueRefreshToken(db, userId);
      await Promise.all([
        rotateRefreshToken(db, token).catch((err) => {
          expect(err).toBeInstanceOf(RefreshTokenError);
        }),
        endWebSessions(db, userId),
      ]);
      expect(await db.authToken.count({ where: { userId } })).toBe(0);
    }
  }, 60_000);

  it('lets exactly one of several parallel refreshes win', async () => {
    const token = await issueRefreshToken(db, userId);
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, () => rotateRefreshToken(db, token)),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) {
      if (r.status === 'rejected') {
        expect(r.reason).toMatchObject({ reason: 'race' });
      }
    }
  });

  it('ends an access token copied before the sign-out, and only then', async () => {
    const { access, refresh } = await issueWebSession(db, userId);
    expect(await accessTokenUser(db, access)).toBe(userId);

    // A rotation spends the refresh token it was issued with. The copy must keep working: another
    // tab may still hold it.
    const next = await rotateRefreshToken(db, refresh);
    expect(await accessTokenUser(db, access)).toBe(userId);
    expect(await accessTokenUser(db, next.access)).toBe(userId);

    await endWebSessions(db, userId);
    expect(await accessTokenUser(db, access)).toBeNull();
    expect(await accessTokenUser(db, next.access)).toBeNull();
  });

  it('accepts a token from before sessions were recorded in it, until it expires', async () => {
    const legacy = await new SignJWT({ kind: 'ACCESS', sub: userId })
      .setProtectedHeader({ alg: 'EdDSA' })
      .setIssuedAt()
      .setExpirationTime('8h')
      .sign(privateKey);
    expect(await accessTokenUser(db, legacy)).toBe(userId);
    expect(await accessTokenUser(db, `${legacy}x`)).toBeNull();
  });
});
