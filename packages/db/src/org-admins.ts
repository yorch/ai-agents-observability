import type { Prisma } from './generated/client/client';

/**
 * The last-admin rule. It lives here because `scripts/create-password-user.ts` runs in the
 * migrations image, which carries this package but not `packages/actions`.
 *
 * Every path that stops someone being an active admin locks the set first, then asks
 * `wouldOrphanAdmins` in the same transaction.
 */

type Tx = Prisma.TransactionClient;
type Admin = { id: string };

/**
 * Locks every active org admin row, ordered by id so concurrent callers take the
 * locks in one order. `FOR NO KEY UPDATE` (F3), not `FOR UPDATE`: it still
 * serialises concurrent demotions (conflicts with itself and with `FOR SHARE`)
 * but is compatible with the `FOR KEY SHARE` that foreign-key checks from audit
 * and grant inserts take on `users`, so those cannot deadlock against it.
 */
export async function lockActiveAdmins(tx: Tx): Promise<Admin[]> {
  return tx.$queryRaw<Admin[]>`
    SELECT id FROM users
    WHERE org_role = 'ORG_ADMIN' AND deactivated_at IS NULL
    ORDER BY id FOR NO KEY UPDATE`;
}

/**
 * The locked admins who have not asked for their account to be deleted. A demotion or a new
 * deletion request must leave one of these: the others are about to go. Read after the lock,
 * in its own statement, so a request that committed while the lock was awaited is seen.
 */
export async function stayingAdmins(tx: Tx, admins: readonly Admin[]): Promise<Admin[]> {
  const pending = await tx.deletionRequest.findMany({
    select: { userId: true },
    where: { processedAt: null, userId: { in: admins.map((a) => a.id) } },
  });
  const leaving = new Set(pending.map((r) => r.userId));
  return admins.filter((a) => !leaving.has(a.id));
}

/**
 * F4: true when `admins` holds nobody but `targetUserId`. Pass `stayingAdmins` for a role change
 * or a deletion request. The erasure job (ingest `run-deletions`) passes the whole locked set:
 * it holds the last request itself, so an admin still waiting there is still an admin.
 */
export function wouldOrphanAdmins(admins: readonly Admin[], targetUserId: string): boolean {
  return admins.every((a) => a.id === targetUserId);
}
