import type { PrismaClient, User } from './generated/client/client';

// Email identity. `users.email` is unique but case-sensitive, and rows written before addresses
// were lowercased keep the case they were typed in, so every write goes through `normalizeEmail`
// and every lookup compares without regard to case.

type UserDb = Pick<PrismaClient, 'user'>;

/** The stored form of an address: trimmed, lowercase, null when empty. */
export function normalizeEmail(raw: string | null | undefined): string | null {
  return raw?.trim().toLowerCase() || null;
}

/**
 * Every account holding this address in any case. More than one only for old rows that differ in
 * case alone.
 */
export async function findUsersByEmail(db: UserDb, email: string): Promise<User[]> {
  const wanted = normalizeEmail(email);
  if (!wanted) {
    return [];
  }
  const rows = await db.user.findMany({
    where: { email: { equals: wanted, mode: 'insensitive' } },
  });
  // Prisma's insensitive `equals` is an ILIKE, where the `_` in `a_b@x.com` also matches `aXb@x.com`.
  return rows.filter((u) => normalizeEmail(u.email) === wanted);
}

/** The account an address signs in to: the exact spelling, else the only match in another case. */
export async function findUserForLogin(db: UserDb, email: string): Promise<User | null> {
  const rows = await findUsersByEmail(db, email);
  return rows.find((u) => u.email === email) ?? (rows.length === 1 ? (rows[0] ?? null) : null);
}
