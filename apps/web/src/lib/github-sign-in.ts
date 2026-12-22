import type { ExternalIdentity } from '@ai-agents-observability/auth';
import {
  findUsersByEmail,
  isUniqueViolation,
  normalizeEmail,
  type Prisma,
  type PrismaClient,
} from '@ai-agents-observability/db';

import { logger } from './logger';
import { getRequestId } from './request-context';

export type GitHubSignIn =
  | { githubLogin: string; ok: true; userId: string }
  | { ok: false; reason: 'account_deactivated'; userId: string };

/**
 * Creates or refreshes the account behind a GitHub identity. Shared by the web callback and the
 * device flow. The account is found by GitHub id and by nothing else: a matching email or login
 * never links or hands over somebody else's row.
 *
 * - `githubLogin` follows renames. GitHub has given the name to this person, so another row still
 *   holding it is stale and loses it.
 * - `email` comes from GitHub, except that a private (null) one never erases a stored address, an
 *   address held by another account is skipped rather than failing the sign-in, and an account with
 *   a password keeps the address it signs in with.
 * - `displayName` belongs to the user once set.
 */
export async function signInGitHubUser(
  db: PrismaClient,
  identity: ExternalIdentity,
): Promise<GitHubSignIn> {
  try {
    return await db.$transaction((tx) => signInTx(tx, identity));
  } catch (err) {
    // Two first sign-ins at once, or an address or login taken since it was checked. The second
    // pass sees the row that won.
    if (!isUniqueViolation(err)) {
      throw err;
    }
    return db.$transaction((tx) => signInTx(tx, identity));
  }
}

async function signInTx(
  tx: Prisma.TransactionClient,
  identity: ExternalIdentity,
): Promise<GitHubSignIn> {
  const githubId = BigInt(identity.external_id);
  const githubLogin = (identity.raw as { login: string }).login;

  const existing = await tx.user.findUnique({
    select: {
      deactivatedAt: true,
      displayName: true,
      email: true,
      githubLogin: true,
      id: true,
      passwordHash: true,
    },
    where: { githubId },
  });
  // Refused before any write, so a refused sign-in does not look like recent activity.
  if (existing?.deactivatedAt) {
    return { ok: false, reason: 'account_deactivated', userId: existing.id };
  }

  if (existing?.githubLogin !== githubLogin) {
    await releaseLogin(tx, githubLogin, existing?.id);
  }
  const email = await usableEmail(tx, normalizeEmail(identity.email), existing);
  const lastSeenAt = new Date();

  const user = existing
    ? await tx.user.update({
        data: {
          ...(existing.displayName === null ? { displayName: identity.display_name } : {}),
          ...(email ? { email } : {}),
          githubLogin,
          lastSeenAt,
        },
        select: { id: true },
        where: { id: existing.id },
      })
    : await tx.user.create({
        data: { displayName: identity.display_name, email, githubId, githubLogin, lastSeenAt },
        select: { id: true },
      });
  return { githubLogin, ok: true, userId: user.id };
}

async function releaseLogin(
  tx: Prisma.TransactionClient,
  githubLogin: string,
  ownId: string | undefined,
): Promise<void> {
  const rows = await tx.user.findMany({
    select: { githubLogin: true, id: true },
    where: { githubLogin: { equals: githubLogin, mode: 'insensitive' } },
  });
  // The filter repeats the comparison because the query is an ILIKE and `_` is legal in a login.
  const stale = rows
    .filter((u) => u.id !== ownId && u.githubLogin?.toLowerCase() === githubLogin.toLowerCase())
    .map((u) => u.id);
  if (stale.length > 0) {
    await tx.user.updateMany({ data: { githubLogin: null }, where: { id: { in: stale } } });
    logger.warn({ reqId: getRequestId(), userIds: stale }, 'auth.github.stale_login_released');
  }
}

/** GitHub's address when this account may take it, else null (leave what is stored). */
async function usableEmail(
  tx: Prisma.TransactionClient,
  email: string | null,
  existing: { email: string | null; id: string; passwordHash: string | null } | null,
): Promise<string | null> {
  if (!email || (existing?.passwordHash && existing.email)) {
    return null;
  }
  const holders = (await findUsersByEmail(tx, email)).filter((u) => u.id !== existing?.id);
  if (holders.length > 0) {
    logger.warn(
      { heldBy: holders.map((u) => u.id), reqId: getRequestId(), userId: existing?.id },
      'auth.github.email_conflict',
    );
    return null;
  }
  return email;
}
