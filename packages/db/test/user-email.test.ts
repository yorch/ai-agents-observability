import { describe, expect, it } from 'vitest';

import { findUserForLogin, findUsersByEmail, normalizeEmail } from '../src/user-email';

const dbWith = (...emails: string[]) =>
  ({ user: { findMany: async () => emails.map((email) => ({ email, id: email })) } }) as never;

describe('email identity', () => {
  it('normalizes', () => {
    expect(normalizeEmail(' Ana@Corp.COM ')).toBe('ana@corp.com');
    expect(normalizeEmail('  ')).toBeNull();
    expect(normalizeEmail(null)).toBeNull();
  });

  // Prisma's insensitive equals is an ILIKE, so the query itself returns aXb@x.com for a_b@x.com.
  it('drops rows that only matched because `_` is a wildcard', async () => {
    const found = await findUsersByEmail(dbWith('aXb@x.com', 'A_B@x.com'), 'a_b@x.com');
    expect(found.map((u) => u.email)).toEqual(['A_B@x.com']);
  });

  it('signs in to the exact spelling, else the only match, else nobody', async () => {
    expect((await findUserForLogin(dbWith('Ana@x.com'), 'ana@x.com'))?.email).toBe('Ana@x.com');
    const two = dbWith('Ana@x.com', 'ANA@x.com');
    expect((await findUserForLogin(two, 'ANA@x.com'))?.email).toBe('ANA@x.com');
    expect(await findUserForLogin(two, 'ana@x.com')).toBeNull();
  });
});
