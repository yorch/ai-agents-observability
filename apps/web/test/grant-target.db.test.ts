// NEVER run against a production or shared database. DB-gated:
//   RUN_DB_TESTS=1 DATABASE_URL=postgresql://... bunx vitest run test/grant-target.db.test.ts
// The login lookup against real ILIKE, where `_` is a wildcard unless escaped.

import { createClient, type PrismaClient } from '@ai-agents-observability/db';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { resolveGrantTarget } from '../src/lib/grant-target';

const DATABASE_URL = process.env.DATABASE_URL;
const RUN = process.env.RUN_DB_TESTS === '1' && !!DATABASE_URL;

describe.skipIf(!RUN)('resolveGrantTarget (real Postgres)', () => {
  let db: PrismaClient;
  const tag = `gt${Math.random().toString(36).slice(2, 10)}`;
  const ids: Record<string, string> = {};
  const ask = (user: string) =>
    resolveGrantTarget(db, { scope: 'USER_SESSIONS', session: '', user });

  beforeAll(async () => {
    vi.stubEnv('JWT_ED25519_PRIVATE_KEY', 'test-only-key');
    db = createClient(DATABASE_URL as string);
    for (const login of [`${tag}-Mixed`, `${tag}xa`]) {
      const u = await db.user.create({ data: { displayName: login, githubLogin: login } });
      ids[login] = u.id;
    }
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db.user.deleteMany({ where: { id: { in: Object.values(ids) } } });
    await db.$disconnect();
  });

  it('finds a login whatever its case', async () => {
    expect(await ask(`@${tag}-mixed`)).toMatchObject({ targetUserId: ids[`${tag}-Mixed`] });
  });

  it('does not treat an underscore as a wildcard', async () => {
    const out = await ask(`${tag}_a`);
    expect(out.ok).toBe(true);
    expect(out).not.toMatchObject({ targetUserId: ids[`${tag}xa`] });
  });
});
