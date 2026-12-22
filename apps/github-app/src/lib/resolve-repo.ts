import {
  isSameRepoName,
  type Prisma,
  type PrismaClient,
  pickRepo,
  repoNameFilter,
} from '@ai-agents-observability/db';
import { parseRepoFullName } from '@ai-agents-observability/github';

/** The `repository` object of a webhook. */
export type RepoPayload = {
  default_branch?: string | null | undefined;
  full_name: string; // "owner/name"
  id: number;
};

type ResolveDb = Pick<PrismaClient, '$transaction' | 'repo'>;

/** Merging moves every session of the duplicate row; Prisma's default is 5 s. */
const TX_TIMEOUT_MS = 60_000;

/**
 * Map a webhook's repository to its `repos` row.
 *
 * GitHub's repository id is the identity: owner and name change on a rename or
 * transfer, and differ in case from what developers clone. Ingest only knows
 * the name, so the row it created may still lack an id, or duplicate one that
 * has it. This settles both: the row takes the id and the payload's current
 * name, and an id-less row of the same name is merged into it.
 *
 * Returns null when the repo is unknown and `create` is false.
 */
export async function resolveRepo(
  db: ResolveDb,
  payload: RepoPayload,
  options: { create: boolean },
): Promise<{ id: string } | null> {
  const parsed = parseRepoFullName(payload.full_name);
  if (!parsed) {
    throw new Error(`resolveRepo: malformed repository full_name "${payload.full_name}"`);
  }
  const { name, owner } = parsed;
  const githubId = BigInt(payload.id);

  const load = async (client: Pick<PrismaClient, 'repo'>) => {
    const rows = await client.repo.findMany({
      where: { OR: [{ githubId }, repoNameFilter(owner, name)] },
    });
    return {
      byId: rows.find((r) => r.githubId === githubId) ?? null,
      sameName: rows.filter((r) => r.githubId !== githubId && isSameRepoName(r, owner, name)),
    };
  };

  const { byId, sameName } = await load(db);
  if (byId && sameName.length === 0 && byId.githubOwner === owner && byId.githubName === name) {
    if (payload.default_branch && payload.default_branch !== byId.defaultBranch) {
      await db.repo.update({
        data: { defaultBranch: payload.default_branch },
        where: { id: byId.id },
      });
    }
    return { id: byId.id };
  }
  if (!options.create && !byId && sameName.every((r) => r.githubId !== null)) {
    return null;
  }

  // First sight, rename or duplicate: rare, so one lock for all of them.
  return db.$transaction(
    async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('repo-identity'))`;
      const current = await load(tx);

      // Another repository held this name and has since been renamed or deleted.
      // Its history is not ours: move it aside. `~` is not legal in a GitHub
      // name, and the next webhook from that repository restores its real one.
      for (const row of current.sameName.filter((r) => r.githubId !== null)) {
        await tx.repo.update({
          data: { githubName: `${row.githubName}~${row.githubId}` },
          where: { id: row.id },
        });
      }

      const unidentified = current.sameName.filter((r) => r.githubId === null);
      const target =
        current.byId ??
        pickRepo(unidentified, owner, name) ??
        (await tx.repo.create({ data: { githubId, githubName: name, githubOwner: owner } }));
      for (const row of unidentified) {
        if (row.id !== target.id) {
          await mergeRepo(tx, row.id, target.id);
        }
      }

      await tx.repo.update({
        data: {
          githubId,
          githubName: name,
          githubOwner: owner,
          ...(payload.default_branch ? { defaultBranch: payload.default_branch } : {}),
        },
        where: { id: target.id },
      });
      return { id: target.id };
    },
    { maxWait: 10_000, timeout: TX_TIMEOUT_MS },
  );
}

/** Move everything that hangs off `from` to `to`, then delete `from`. */
async function mergeRepo(tx: Prisma.TransactionClient, from: string, to: string): Promise<void> {
  // Children (links, reviews, check runs, rollup) follow by ON UPDATE CASCADE.
  await tx.$executeRaw`
    UPDATE pull_requests p SET repo_id = ${to}::uuid
    WHERE p.repo_id = ${from}::uuid
      AND NOT EXISTS (
        SELECT 1 FROM pull_requests q WHERE q.repo_id = ${to}::uuid AND q.pr_number = p.pr_number
      )`;
  // A PR number on both rows is one PR: keep the target's row, and the links.
  await tx.$executeRaw`
    INSERT INTO session_pr_links (session_id, repo_id, pr_number, linked_at, link_source)
    SELECT session_id, ${to}::uuid, pr_number, linked_at, link_source
    FROM session_pr_links WHERE repo_id = ${from}::uuid
    ON CONFLICT DO NOTHING`;
  await tx.$executeRaw`
    INSERT INTO session_commit_links
      (session_id, repo_id, commit_sha, author_login, committed_at, linked_at)
    SELECT session_id, ${to}::uuid, commit_sha, author_login, committed_at, linked_at
    FROM session_commit_links WHERE repo_id = ${from}::uuid
    ON CONFLICT DO NOTHING`;
  // run-kind-exempt: re-pointing rows, not reporting; every run kind moves.
  await tx.$executeRaw`UPDATE sessions SET repo_id = ${to}::uuid WHERE repo_id = ${from}::uuid`;
  await tx.$executeRaw`
    UPDATE repos t SET
      owning_team_id = COALESCE(t.owning_team_id, f.owning_team_id),
      first_seen_at = LEAST(t.first_seen_at, f.first_seen_at)
    FROM repos f WHERE t.id = ${to}::uuid AND f.id = ${from}::uuid`;
  await tx.repo.delete({ where: { id: from } });
}
