import { computePRRollup, getJiraProjectAllowlist } from '@ai-agents-observability/db';
import {
  createGitHubClient,
  listPRCommitShas,
  parseRepoFullName,
  resolveApiBase,
} from '@ai-agents-observability/github';
import type { RepoConfig } from '@ai-agents-observability/schemas';
import { parseRepoConfig } from '@ai-agents-observability/schemas';
import type { EmitterWebhookEvent } from '@octokit/webhooks';
import type { Logger } from 'pino';
import type { Config } from '../config';
import { loadAppPrivateKey } from '../lib/app-private-key';
import { backfillPRLinks, matchableHeadBranch } from '../lib/backfill-pr-links';
import { getInstallationToken } from '../lib/installation-token';
import { buildCommentBody, postPRComment } from '../lib/pr-comment';
import { prState, upsertPullRequest } from '../lib/pr-upsert';
import type { AppDb } from '../types';

/** `.aiot.yml` holds a version field and four booleans. 64 KB is generous. */
const MAX_CONFIG_BYTES = 64 * 1024;

/**
 * Read a response body, giving up once it exceeds `maxBytes`. Returns null when
 * the cap is hit or the body is missing.
 *
 * The obvious version of this — check `Content-Length`, then `await res.text()`
 * — does not work, and both halves fail for their own reason. A header that is
 * absent or non-numeric produces `0` or `NaN`, and neither is `> maxBytes`, so
 * an attacker omits the header and walks straight past the guard. And checking
 * the decoded string afterwards is far too late: `text()` has already buffered
 * the whole body, which is the allocation the cap exists to prevent. (It is
 * also not a byte count — `String.length` is UTF-16 code units.)
 *
 * So the count has to happen DURING the read, over the raw bytes, with the
 * stream cancelled the moment the budget is gone.
 */
export async function readCapped(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) {
    return null;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(joined);
}

/**
 * Every action that changes something we store. The payload carries the whole
 * PR, so they all go through the same upsert.
 */
const HANDLED_ACTIONS: ReadonlySet<string> = new Set([
  'opened',
  'synchronize',
  'reopened',
  'closed',
  'edited',
  'ready_for_review',
  'converted_to_draft',
  'review_requested',
  'review_request_removed',
  'labeled',
  'unlabeled',
]);

/** Actions after which new sessions may match the open PR. */
const LINK_ACTIONS: ReadonlySet<string> = new Set(['opened', 'synchronize', 'reopened']);

/**
 * The PR number a merged revert PR undoes, or null.
 *
 * GitHub's Revert button titles the PR `Revert "<title>"` and writes
 * `Reverts owner/repo#123`; people also shorten it to `Reverts #123`. A number
 * qualified with another repository is not one of ours.
 */
export function revertedPrNumber(
  title: string | null | undefined,
  body: string | null | undefined,
  repoFullName: string,
): number | null {
  if (!/^Revert\s+["“”]/i.test(title ?? '')) {
    return null;
  }
  const match = /\bReverts\s+([\w.-]+\/[\w.-]+)?#(\d+)/i.exec(body ?? '');
  if (!match || (match[1] && match[1].toLowerCase() !== repoFullName.toLowerCase())) {
    return null;
  }
  return Number(match[2]);
}

type PullRequestEvent = EmitterWebhookEvent<'pull_request'>['payload'];

export async function handlePullRequest(
  payload: PullRequestEvent,
  db: AppDb,
  config: Config,
  logger: Logger,
): Promise<void> {
  const { action, pull_request: pr, repository: repo } = payload;
  const installationId = (payload as { installation?: { id: number } }).installation?.id ?? null;

  logger.info({ action, pr: pr.number, repo: repo.full_name }, 'pr.webhook');

  // The rest (assigned, locked, …) change nothing we store.
  if (!HANDLED_ACTIONS.has(action)) {
    return;
  }

  const jiraAllowlist = await getJiraProjectAllowlist(db, config.jira_project_keys);
  const { applied, prNumber, repoId } = await upsertPullRequest(
    db,
    repo,
    pr as Parameters<typeof upsertPullRequest>[2],
    prState(pr),
    jiraAllowlist,
  );
  if (!applied) {
    logger.info({ action, pr: prNumber, repo: repo.full_name }, 'pr.webhook.stale');
    return;
  }

  const headBranch = matchableHeadBranch(pr.head, repo);

  if (LINK_ACTIONS.has(action)) {
    // Link sessions while the PR is still open (branch-name match only — cheap,
    // no API call) so open-PR dashboards see links before merge-time reconcile.
    const linked = await backfillPRLinks(
      db,
      repoId,
      prNumber,
      headBranch,
      pr.created_at ? new Date(pr.created_at) : null,
      { lookbackDays: config.pr_link_lookback_days },
    );
    if (linked > 0) {
      logger.info({ linked, pr: prNumber, repo: repo.full_name }, 'pr.backfill.open');
    }
    return;
  }

  if (action === 'closed') {
    if (pr.merged) {
      // Resolve owner/name and the installation token once — both the
      // commit-SHA fetch and the PR comment need them.
      const parsed = parseRepoFullName(repo.full_name);
      if (!parsed) {
        logger.warn({ full_name: repo.full_name, pr: prNumber }, 'pr.bad_repo_name');
      }
      let installToken: string | null = null;
      if (installationId && parsed) {
        try {
          installToken = await getInstallationToken(
            installationId,
            config.github_app_id,
            loadAppPrivateKey(config.github_app_private_key_b64),
            config.github_host,
          );
        } catch (err) {
          logger.warn({ err, pr: prNumber }, 'pr.install_token_failed');
        }
      }

      // At merge, also match sessions by commit SHA — catches rebased/renamed
      // branches and squash merges that the branch-name match misses.
      let commitShas: string[] = [];
      if (installToken && parsed) {
        const client = createGitHubClient({ host: config.github_host, token: installToken });
        commitShas = await listPRCommitShas(client, parsed.owner, parsed.name, prNumber);
      }

      const linked = await backfillPRLinks(
        db,
        repoId,
        prNumber,
        headBranch,
        pr.created_at ? new Date(pr.created_at) : null,
        { commitShas, lookbackDays: config.pr_link_lookback_days },
      );
      logger.info({ linked, pr: prNumber, repo: repo.full_name }, 'pr.backfill');

      const rollupResult = await computePRRollup(db, repoId, prNumber);
      logger.info({ ...rollupResult, pr: prNumber }, 'pr.rollup');

      // P5-003: Revert detection.
      const originalPrNumber = revertedPrNumber(pr.title, pr.body, repo.full_name);

      if (originalPrNumber !== null) {
        const revertedAt = pr.merged_at ? new Date(pr.merged_at) : new Date();

        // Both writes are atomic: if one fails the other is rolled back,
        // preventing a half-linked revert pair.
        await db.$transaction([
          db.pullRequest.updateMany({
            data: { revertedAt },
            where: { prNumber: originalPrNumber, repoId },
          }),
          db.pullRequest.update({
            data: { revertOfPrNumber: originalPrNumber },
            where: { repoId_prNumber: { prNumber, repoId } },
          }),
        ]);

        logger.info({ originalPrNumber, prNumber }, 'pr.revert.detected');
      }

      if (installToken && parsed) {
        try {
          await maybePostComment(db, config, logger, repoId, prNumber, pr, parsed, installToken);
        } catch (err) {
          logger.warn({ err, pr: prNumber }, 'pr.comment.failed');
        }
      }
    }
  }
}

async function maybePostComment(
  db: AppDb,
  config: Config,
  logger: Logger,
  repoId: string,
  prNumber: number,
  pr: PullRequestEvent['pull_request'],
  // Pre-validated by parseRepoFullName in the caller; URL-encoded below before
  // interpolating into the fetch URL (defense-in-depth against path injection,
  // even though the payload is signed).
  { name, owner }: { name: string; owner: string },
  installToken: string,
): Promise<void> {
  const apiBase = resolveApiBase(config.github_host);

  const mergeCommitSha = (pr as { merge_commit_sha?: string | null }).merge_commit_sha;
  const refParam = mergeCommitSha ? `?ref=${encodeURIComponent(mergeCommitSha)}` : '';

  const configRes = await fetch(
    `${apiBase}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}/contents/.aiot.yml${refParam}`,
    {
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `Bearer ${installToken}`,
        'X-GitHub-Api-Version': '2022-11-28',
      },
    },
  );

  if (!configRes.ok) {
    return;
  }

  // `.aiot.yml` is a handful of booleans. The raw-content endpoint will serve a
  // file up to 100 MB, and this one is attacker-controlled: it is fetched at the
  // merge commit of the PR being processed, so whoever got that PR merged chose
  // its contents. Cap before reading the body into memory.
  //
  // Note what this is NOT defending against. A YAML alias bomb is the obvious
  // worry here and it does not apply: js-yaml resolves aliases to *shared
  // references*, so a 783-byte file whose serialized form would be ~1.5 TB
  // parses through `parseRepoConfig` in 0.4ms with no measurable allocation
  // (measured), and nothing downstream deep-walks the result — the handler only
  // reads `pr_bot.enabled`. The real exposure is the boring one: a large file,
  // which `readCapped` bounds while reading rather than after.
  const yamlText = await readCapped(configRes, MAX_CONFIG_BYTES);
  if (yamlText === null) {
    logger.warn({ max_bytes: MAX_CONFIG_BYTES, pr: prNumber }, 'pr.config.too_large');
    return;
  }
  const repoConfig: RepoConfig | null = parseRepoConfig(yamlText);
  if (!repoConfig?.pr_bot.enabled) {
    return;
  }

  const rollup = await db.pRRollup.findUnique({
    where: { repoId_prNumber: { prNumber, repoId } },
  });
  if (!rollup) {
    return;
  }

  // Distinct agents that contributed to this PR — drives the comment header
  // label (single claude_code is left unlabelled by multiAgentLabels).
  const agentRows = rollup.contributingSessionIds.length
    ? await db.session.findMany({
        distinct: ['agentType'],
        select: { agentType: true },
        where: { sessionId: { in: rollup.contributingSessionIds } },
      })
    : [];
  const agentTypes = agentRows.map((r) => r.agentType as string);

  const body = buildCommentBody(rollup, repoConfig, agentTypes);
  const posted = await postPRComment(owner, name, prNumber, body, installToken, config.github_host);
  logger.info(
    { posted, pr: prNumber, repo: `${owner}/${name}` },
    posted ? 'pr.comment.posted' : 'pr.comment.skipped_existing',
  );
}
