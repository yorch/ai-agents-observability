// NEVER run this against a production (or any shared) database: it creates and deletes users.
//
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bun run --cwd packages/auth test:db

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { generateKeyPair } from 'jose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { setKeysForTesting } from '../src/keys';
import {
  endWebSessions,
  issueRefreshToken,
  RefreshTokenError,
  rotateRefreshToken,
} from '../src/tokens';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN_DB_TESTS = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN_DB_TESTS)('web sessions (real Postgres)', () => {
  let db: PrismaClient;
  let userId: string;

  beforeAll(async () => {
    const { privateKey, publicKey } = await generateKeyPair('EdDSA', { extractable: true });
    setKeysForTesting(privateKey, publicKey);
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
});
