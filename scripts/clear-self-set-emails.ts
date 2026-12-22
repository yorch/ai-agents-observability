/**
 * Operator script: clears email addresses that users typed into their own profile.
 *
 * Up to v3.3.0 anyone could set their profile email to any unused address, with no check that they
 * own it, and a session shared with that address went to them. Later versions take the address from
 * GitHub, but do not touch the ones already claimed. Run this once after upgrading. See
 * docs/runbooks/self-set-emails.md.
 *
 * Usage:
 *   DATABASE_URL=postgres://... bun run scripts/clear-self-set-emails.ts            # report only
 *   DATABASE_URL=postgres://... bun run scripts/clear-self-set-emails.ts --apply
 *
 *   --include-unrecorded  Also handle addresses with no record of who set them. Versions before
 *                         v3.3.0 did not record a profile change, so this is everyone else.
 *
 * Only GitHub accounts without a password are cleared: their next sign-in fills the address in
 * again. Accounts with a password sign in with the address, so they are listed for you to check.
 * Each cleared account gets an audit row, and is not reported again.
 */

import { createClient, type PrismaClient } from '@ai-agents-observability/db';

const CLEARED_NOTE = 'An operator cleared an email address nobody had verified';

export type Account = {
  email: string;
  githubLogin: string | null;
  id: string;
  /** Sessions other people share with this account right now. */
  liveShares: number;
};

export type Report = {
  /** GitHub accounts without a password: safe to clear. */
  clear: Account[];
  /** Accounts that need a person to look at them. */
  review: Account[];
  /** Accounts left out because nothing records who set their address. */
  unrecorded: number;
};

export async function findSelfSetEmails(
  db: PrismaClient,
  opts: { includeUnrecorded: boolean },
): Promise<Report> {
  const [edits, cleared, users, shares] = await Promise.all([
    db.auditLog.groupBy({
      _max: { id: true },
      by: ['actorUserId'],
      where: {
        action: 'PROFILE_UPDATED',
        actorUserId: { not: null },
        justification: { contains: 'email', startsWith: 'Changed fields:' },
      },
    }),
    db.auditLog.groupBy({
      _max: { id: true },
      by: ['targetUserId'],
      where: { action: 'PROFILE_UPDATED', actorUserId: null, justification: CLEARED_NOTE },
    }),
    db.user.findMany({
      orderBy: { createdAt: 'asc' },
      select: { email: true, githubId: true, githubLogin: true, id: true, passwordHash: true },
      where: { email: { not: null } },
    }),
    db.accessGrant.groupBy({
      _count: { _all: true },
      by: ['granteeUserId'],
      where: {
        expiresAt: { gt: new Date() },
        grantedAt: { not: null },
        revokedAt: null,
        targetSessionId: { not: null },
      },
    }),
  ]);
  const editedAt = new Map(edits.map((e) => [e.actorUserId, e._max.id ?? 0n]));
  const clearedAt = new Map(cleared.map((c) => [c.targetUserId, c._max.id ?? 0n]));
  const shareCount = new Map(shares.map((s) => [s.granteeUserId, s._count._all]));

  const report: Report = { clear: [], review: [], unrecorded: 0 };
  for (const { email, githubId, githubLogin, id, passwordHash } of users) {
    const edited = editedAt.get(id);
    const lastCleared = clearedAt.get(id);
    // Whatever was filled in after the last clearing came from GitHub.
    if (email === null || (lastCleared !== undefined && lastCleared > (edited ?? 0n))) {
      continue;
    }
    if (edited === undefined && !opts.includeUnrecorded) {
      report.unrecorded += 1;
      continue;
    }
    const account = { email, githubLogin, id, liveShares: shareCount.get(id) ?? 0 };
    (githubId !== null && passwordHash === null ? report.clear : report.review).push(account);
  }
  return report;
}

/** Clears one address, unless the account changed since it was reported. */
export async function clearEmail(db: PrismaClient, account: Account): Promise<boolean> {
  return db.$transaction(async (tx) => {
    const { count } = await tx.user.updateMany({
      data: { email: null },
      where: {
        email: account.email,
        githubId: { not: null },
        id: account.id,
        passwordHash: null,
      },
    });
    if (count === 0) {
      return false;
    }
    await tx.auditLog.create({
      data: { action: 'PROFILE_UPDATED', justification: CLEARED_NOTE, targetUserId: account.id },
    });
    return true;
  });
}

function print(accounts: Account[]): void {
  for (const a of accounts) {
    const login = a.githubLogin ? `@${a.githubLogin}` : 'no GitHub login';
    const shares = a.liveShares > 0 ? `  CAN OPEN ${a.liveShares} SHARED SESSION(S)` : '';
    console.log(`  ${a.id}  ${login}  ${a.email}${shares}`);
  }
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const unknown = args.filter((a) => a !== '--apply' && a !== '--include-unrecorded');
  if (unknown.length > 0) {
    console.error(`Unknown argument: ${unknown.join(' ')}`);
    console.error('Usage: clear-self-set-emails.ts [--apply] [--include-unrecorded]');
    return 1;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error('DATABASE_URL environment variable is required');
    return 1;
  }
  const apply = args.includes('--apply');
  const db = createClient(databaseUrl);
  try {
    const report = await findSelfSetEmails(db, {
      includeUnrecorded: args.includes('--include-unrecorded'),
    });
    console.log(`GitHub accounts whose email will be cleared: ${report.clear.length}`);
    print(report.clear);
    console.log(`Other accounts, to check by hand (never changed): ${report.review.length}`);
    print(report.review);
    if (report.unrecorded > 0) {
      console.log(
        `Not listed: ${report.unrecorded} account(s) with no record of who set the address ` +
          '(--include-unrecorded lists them).',
      );
    }
    if (!apply) {
      console.log('Dry run: nothing was changed. Run again with --apply to clear them.');
      return 0;
    }
    let cleared = 0;
    for (const account of report.clear) {
      if (await clearEmail(db, account)) {
        cleared += 1;
      } else {
        console.log(`Skipped ${account.id}: it changed while this was running.`);
      }
    }
    console.log(`Cleared ${cleared} email address(es).`);
    return 0;
  } catch (err) {
    console.error('Error:', err instanceof Error ? err.message : err);
    return 1;
  } finally {
    await db.$disconnect();
  }
}

if (import.meta.main) {
  process.exit(await main());
}
