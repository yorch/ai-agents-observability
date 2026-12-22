import type { PrismaClient } from './generated/client/client';

type RepoRow = {
  firstSeenAt: Date;
  githubId: bigint | null;
  githubName: string;
  githubOwner: string;
  id: string;
};

/** Prisma filter for {@link isSameRepoName}. A superset: always re-check the rows it returns. */
export function repoNameFilter(owner: string, name: string) {
  return {
    githubName: { equals: name, mode: 'insensitive' as const },
    githubOwner: { equals: owner, mode: 'insensitive' as const },
  };
}

/**
 * GitHub owner and repository names are case-insensitive, while git keeps
 * whatever case the developer cloned with.
 *
 * The comparison is repeated here, on top of `mode: 'insensitive'`, because
 * Prisma compiles that to ILIKE, where the `_` of a name like `my_repo` is a
 * wildcard and would also match `my-repo`.
 */
export function isSameRepoName(
  row: { githubName: string; githubOwner: string },
  owner: string,
  name: string,
): boolean {
  return (
    row.githubOwner.toLowerCase() === owner.toLowerCase() &&
    row.githubName.toLowerCase() === name.toLowerCase()
  );
}

/** Best row first: the one GitHub has confirmed, then the exact spelling, then the oldest. */
export function pickRepo<T extends RepoRow>(rows: T[], owner: string, name: string): T | null {
  const rank = (r: T) =>
    (r.githubId !== null ? 0 : 2) + (r.githubOwner === owner && r.githubName === name ? 0 : 1);
  return (
    [...rows].sort(
      (a, b) => rank(a) - rank(b) || a.firstSeenAt.getTime() - b.firstSeenAt.getTime(),
    )[0] ?? null
  );
}

/** Find a repo by name, ignoring case. For callers that do not know GitHub's repository id. */
export async function findRepoByName(
  db: Pick<PrismaClient, 'repo'>,
  owner: string,
  name: string,
): Promise<{ id: string } | null> {
  const rows = await db.repo.findMany({ where: repoNameFilter(owner, name) });
  return pickRepo(
    rows.filter((r) => isSameRepoName(r, owner, name)),
    owner,
    name,
  );
}
