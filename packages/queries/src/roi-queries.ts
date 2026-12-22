import { Prisma } from '@ai-agents-observability/db';

import { getPrisma } from './db';
import { prPeopleSql } from './pr-people';
import {
  groupIsShown,
  groupItems,
  type Held,
  held,
  hideNested,
  holdBack,
  shownRows,
} from './small-groups';

// Outcome-based ROI queries (org scope). These complement org-queries' delivery
// stats (throughput, cycle time, cost-per-PR) by joining agent SPEND to delivery
// OUTCOMES: spend tied up in reverted work, the cost gap between clean-CI and
// CI-failed merges, cost allocation by Jira initiative, and per-repo ROI quality.
//
// PR-level numbers have one row per pull request, cost from its pr_rollup, so no
// double-counting. Like the delivery queries they are NOT visibility-policy filtered: a PR
// is an org artifact, so its total cost and the counts of PRs are shown to every org reader.
// A part of that cost (a repo, a CI outcome, reverted work) can be one developer's, so it
// follows the small-group rule over the people who worked on the PRs, and so does spend per
// Jira ticket (`getJiraSpend`).

export type OrgRoiSummary = {
  ciCleanMergeRate: number; // merged PRs with no CI failures / merged PRs
  costPerMergedPr: number;
  mergedPrs: number;
  revertedPrs: number;
  /** Reverted spend / total spend. Null: hidden, as `revertedSpendUsd`. */
  revertedSpendShare: number | null;
  /** Null: hidden, because one or two developers worked on the reverted PRs. */
  revertedSpendUsd: number | null;
  totalSpendUsd: number;
};

export async function getOrgRoiSummary(
  since: Date,
  canViewIndividuals: boolean,
): Promise<OrgRoiSummary> {
  const rows = await getPrisma().$queryRaw<
    {
      ci_failed_merged_prs: bigint;
      clean_merged_prs: bigint;
      merged_prs: bigint;
      merged_spend: number | null;
      reverted_prs: bigint;
      reverted_spend: number | null;
      reverted_user_ids: string[] | null;
      total_spend: number | null;
    }[]
  >(Prisma.sql`
    SELECT
      COALESCE(SUM(prr.total_cost_usd), 0)                                          AS total_spend,
      COUNT(pr.github_id) FILTER (WHERE pr.state = 'MERGED')                        AS merged_prs,
      COALESCE(SUM(prr.total_cost_usd) FILTER (WHERE pr.state = 'MERGED'), 0)       AS merged_spend,
      COUNT(pr.github_id) FILTER (WHERE pr.reverted_at IS NOT NULL)                 AS reverted_prs,
      COALESCE(SUM(prr.total_cost_usd) FILTER (WHERE pr.reverted_at IS NOT NULL), 0) AS reverted_spend,
      ${prPeopleSql(Prisma.sql`pr.reverted_at IS NOT NULL`)}                      AS reverted_user_ids,
      COUNT(pr.github_id) FILTER (
        WHERE pr.state = 'MERGED' AND COALESCE(prr.check_failures_count, 0) = 0
      )                                                                             AS clean_merged_prs,
      COUNT(pr.github_id) FILTER (
        WHERE pr.state = 'MERGED' AND COALESCE(prr.check_failures_count, 0) > 0
      )                                                                             AS ci_failed_merged_prs
    FROM pull_requests pr
    LEFT JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    WHERE pr.opened_at >= ${since}
  `);

  const r = rows[0];
  const totalSpend = Number(r?.total_spend ?? 0);
  const mergedSpend = Number(r?.merged_spend ?? 0);
  const merged = Number(r?.merged_prs ?? 0);
  const cleanMerged = Number(r?.clean_merged_prs ?? 0);
  const revertedSpend = groupIsShown(r?.reverted_user_ids?.length ?? 0, canViewIndividuals)
    ? Number(r?.reverted_spend ?? 0)
    : null;

  return {
    ciCleanMergeRate: merged > 0 ? cleanMerged / merged : 0,
    costPerMergedPr: merged > 0 ? mergedSpend / merged : 0,
    mergedPrs: merged,
    revertedPrs: Number(r?.reverted_prs ?? 0),
    revertedSpendShare:
      revertedSpend === null ? null : totalSpend > 0 ? revertedSpend / totalSpend : 0,
    revertedSpendUsd: revertedSpend,
    totalSpendUsd: totalSpend,
  };
}

export type CiCostCorrelation = {
  /**
   * Null: hidden. If one side is about one or two developers, both are hidden. With PRs on one
   * side only, its average is the cost per merged PR beside it, which is always shown.
   */
  cleanAvgCost: number | null;
  cleanCount: number;
  failedAvgCost: number | null;
  failedCount: number;
};

// Compares the average agent cost of merged PRs that passed CI cleanly vs those
// that needed one or more failing check runs along the way. A large gap is a
// concrete "rework costs money" signal.
//
// Scoped on opened_at (matching getOrgRoiSummary, so both describe the same trailing
// window of PRs) and counted with COUNT(total_cost_usd) — not COUNT(*) — so the "N
// PRs" label and the AVG cover the same costed population (PRs whose rollup has a
// non-null cost). PRs without a cost rollup contribute to neither.
export async function getCiCostCorrelation(
  since: Date,
  canViewIndividuals: boolean,
): Promise<CiCostCorrelation> {
  const rows = await getPrisma().$queryRaw<
    { avg_cost: number; clean: boolean; count: bigint; user_ids: string[] | null }[]
  >(Prisma.sql`
    SELECT
      COALESCE(prr.check_failures_count, 0) = 0 AS clean,
      COUNT(*)                                  AS count,
      AVG(prr.total_cost_usd)                   AS avg_cost,
      ${prPeopleSql()}                          AS user_ids
    FROM pull_requests pr
    JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    WHERE pr.state = 'MERGED' AND pr.opened_at >= ${since} AND prr.total_cost_usd IS NOT NULL
    GROUP BY 1
  `);

  const shown = shownRows(holdBack(rows, canViewIndividuals || rows.length === 1, (r) => r));
  const side = (clean: boolean) => {
    const row = rows.find((r) => r.clean === clean);
    return {
      avg: !row ? 0 : shown.includes(row) ? Number(row.avg_cost) : null,
      count: Number(row?.count ?? 0),
    };
  };
  const [clean, failed] = [side(true), side(false)];
  return {
    cleanAvgCost: clean.avg,
    cleanCount: clean.count,
    failedAvgCost: failed.avg,
    failedCount: failed.count,
  };
}

type TicketRow = {
  business_value: number | null;
  epic_key: string | null;
  epic_summary: string | null;
  issue_type: string | null;
  jira_key: string;
  merged_prs: bigint | null;
  pr_cost: number | null;
  pr_count: bigint | null;
  pr_user_count: bigint | null;
  project_name: string | null;
  session_cost: number | null;
  session_count: bigint | null;
  status: string | null;
  story_points: number | null;
  summary: string | null;
  user_ids: string[] | null;
};

export type JiraSpendRow = {
  issueType: string | null;
  jiraKey: string;
  mergedPrs: number;
  prCount: number;
  sessionCostUsd: number;
  sessionCount: number;
  status: string | null;
  summary: string | null;
  totalCostUsd: number;
};

export type EpicSpendRow = {
  epicKey: string;
  epicSummary: string | null;
  mergedPrs: number;
  sessionCostUsd: number;
  ticketCount: number;
};

export type ProjectSpendRow = {
  mergedPrs: number;
  projectKey: string;
  projectName: string | null;
  sessionCostUsd: number;
  ticketCount: number;
};

export type IssueTypeSpendRow = {
  issueType: string;
  sessionCostUsd: number;
  ticketCount: number;
};

// Cost-per-story-point — the one ROI denominator that isn't LOC-vanity. Only tickets
// that carry BOTH an estimate and agent spend in the window count, so an unestimated
// backlog or an unrun sync-jira job yields a null rate rather than a misleading one.
export type StoryPointEconomics = {
  costPerPoint: number | null;
  sessionCostUsd: number;
  ticketCount: number;
  totalStoryPoints: number;
};

// Real per-issue value (JIRA_VALUE_FIELD) of the tickets that also had agent spend. All
// zero when the sync has no values: the ROI page then uses the flat story-point proxy.
export type BusinessValueEconomics = {
  sessionCostUsd: number;
  ticketCount: number;
  totalValueUsd: number;
};

export type JiraSpend = {
  /** Null when it is about fewer than three developers and the reader sees totals only. */
  businessValue: BusinessValueEconomics | null;
  epics: Held<EpicSpendRow>;
  issueTypes: Held<IssueTypeSpendRow>;
  projects: Held<ProjectSpendRow>;
  /** Null under the same rule as `businessValue`. */
  storyPoints: StoryPointEconomics | null;
  tickets: Held<JiraSpendRow>;
};

const UNCLASSIFIED = 'Unclassified';

/** A ticket key names the work of one person, so hidden ones are counted, not named. */
const countOnly = (hidden: Set<unknown>) =>
  hidden.size > 0 ? { count: hidden.size, names: [] } : undefined;

/**
 * Agent spend by Jira ticket, and the same tickets added up by project, epic, issue type,
 * estimate and value. One read for all of them: they are shown side by side, so they must
 * agree, and what may be hidden in one depends on what the others show (`hideNested`).
 *
 * Two spend grains per ticket: PR-rollup spend (key from the PR branch/title) and direct
 * session spend (key from the session's branch), which also counts work that never reached
 * a PR. The groupings add up session spend. Session spend leaves out people who do not
 * share with the org, like every other org aggregate.
 *
 * A ticket is often one person's work, so a reader who may not see individuals gets it only
 * when at least `MIN_GROUP_USERS` developers are behind its sessions, and behind its PR
 * spend. A ticket with PRs and no spend is about nobody's spend, and shown.
 *
 * The project is the prefix of the key (PLAT-123 → PLAT), so it works before sync-jira has
 * run; names, epics, types, estimates and values come from jira_issues.
 */
export async function getJiraSpend(
  since: Date,
  canViewIndividuals: boolean,
  { groupLimit = 10, ticketLimit = 15 }: { groupLimit?: number; ticketLimit?: number } = {},
): Promise<JiraSpend> {
  const rows = await getPrisma().$queryRaw<TicketRow[]>(Prisma.sql`
    WITH pr_spend AS (
      SELECT
        pr.jira_key                                              AS jira_key,
        COUNT(pr.github_id)                                      AS pr_count,
        COUNT(pr.github_id) FILTER (WHERE pr.state = 'MERGED')   AS merged_prs,
        COALESCE(SUM(prr.total_cost_usd), 0)                     AS pr_cost
      FROM pull_requests pr
      LEFT JOIN pr_rollups prr
        ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
      WHERE pr.opened_at >= ${since} AND pr.jira_key IS NOT NULL
      GROUP BY pr.jira_key
    ),
    pr_people AS (
      SELECT pr.jira_key AS jira_key, COUNT(DISTINCT c.user_id) AS pr_user_count
      FROM pull_requests pr
      JOIN pr_rollups prr ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
      CROSS JOIN LATERAL unnest(prr.contributing_user_ids) AS c(user_id)
      WHERE pr.opened_at >= ${since} AND pr.jira_key IS NOT NULL
      GROUP BY pr.jira_key
    ),
    session_spend AS (
      SELECT
        s.jira_key                            AS jira_key,
        COUNT(*)                              AS session_count,
        COALESCE(SUM(s.total_cost_usd), 0)    AS session_cost,
        ARRAY_AGG(DISTINCT s.user_id::text)   AS user_ids
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since} AND s.jira_key IS NOT NULL
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY s.jira_key
    )
    SELECT
      COALESCE(p.jira_key, ss.jira_key) AS jira_key,
      ji.summary, ji.status, ji.issue_type, ji.epic_key, ji.project_name,
      ji.story_points, ji.business_value,
      epic.summary                      AS epic_summary,
      p.pr_count, p.merged_prs, p.pr_cost, pp.pr_user_count,
      ss.session_count, ss.session_cost, ss.user_ids
    FROM pr_spend p
    FULL OUTER JOIN session_spend ss ON ss.jira_key = p.jira_key
    LEFT JOIN pr_people pp ON pp.jira_key = p.jira_key
    LEFT JOIN jira_issues ji ON ji.key = COALESCE(p.jira_key, ss.jira_key)
    LEFT JOIN jira_issues epic ON epic.key = ji.epic_key
    ORDER BY GREATEST(COALESCE(p.pr_cost, 0), COALESCE(ss.session_cost, 0)) DESC, jira_key
  `);

  const tickets = rows.map((r) => ({
    businessValue: Number(r.business_value ?? 0),
    epicKey: r.epic_key,
    epicSummary: r.epic_summary,
    hasSessions: Number(r.session_count ?? 0) > 0,
    projectKey: r.jira_key.split('-', 1)[0] ?? r.jira_key,
    projectName: r.project_name,
    prUsers: Number(r.pr_user_count ?? 0),
    row: {
      issueType: r.issue_type,
      jiraKey: r.jira_key,
      mergedPrs: Number(r.merged_prs ?? 0),
      prCount: Number(r.pr_count ?? 0),
      sessionCostUsd: Number(r.session_cost ?? 0),
      sessionCount: Number(r.session_count ?? 0),
      status: r.status,
      summary: r.summary,
      totalCostUsd: Number(r.pr_cost ?? 0),
    } satisfies JiraSpendRow,
    storyPoints: Number(r.story_points ?? 0),
    user_ids: r.user_ids ?? [],
  }));
  type Ticket = (typeof tickets)[number];

  // A ticket without a session or a merged PR is in no group.
  const grouped = (t: Ticket) => t.hasSessions || t.row.mergedPrs > 0;
  const byProject = (t: Ticket) => (grouped(t) ? t.projectKey : null);
  const byEpic = (t: Ticket) => (grouped(t) ? t.epicKey : null);
  const byType = (t: Ticket) => (t.hasSessions ? (t.row.issueType ?? UNCLASSIFIED) : null);
  const estimated = (t: Ticket) => (t.hasSessions && t.storyPoints > 0 ? 'yes' : null);
  const valued = (t: Ticket) => (t.hasSessions && t.businessValue > 0 ? 'yes' : null);
  const tables = [byProject, byEpic, byType, estimated, valued];
  const hidden = canViewIndividuals
    ? { groups: tables.map(() => new Set<string>()), items: new Set<Ticket>() }
    : hideNested(tickets, tables, (t) => !groupIsShown(t.prUsers, false));

  const spendOf = (list: Ticket[]) => list.reduce((sum, t) => sum + t.row.sessionCostUsd, 0);
  /** One table: the groups on show, largest spend first, and how many are not. */
  const table = <R extends { sessionCostUsd: number }>(
    index: number,
    toRow: (key: string, list: Ticket[]) => R,
    limit = Number.POSITIVE_INFINITY,
  ): Held<R> => {
    const groups = groupItems(tickets, tables[index] ?? (() => null));
    const hiddenKeys = hidden.groups[index] ?? new Set<string>();
    const out = [...groups]
      .filter(([key]) => !hiddenKeys.has(key))
      .map(([key, list]) => toRow(key, list))
      .sort((a, b) => b.sessionCostUsd - a.sessionCostUsd)
      .slice(0, limit);
    return held(out, countOnly(hiddenKeys));
  };
  const mergedOf = (list: Ticket[]) => list.reduce((sum, t) => sum + t.row.mergedPrs, 0);
  const sumOf = (index: number, value: (t: Ticket) => number) => {
    const list = tickets.filter((t) => tables[index]?.(t) === 'yes');
    return hidden.groups[index]?.has('yes')
      ? null
      : {
          sessionCostUsd: spendOf(list),
          ticketCount: list.length,
          total: list.reduce((sum, t) => sum + value(t), 0),
        };
  };

  const ticketRows = tickets
    .filter((t) => !hidden.items.has(t))
    .slice(0, ticketLimit)
    .map((t) => t.row);
  const points = sumOf(3, (t) => t.storyPoints);
  const value = sumOf(4, (t) => t.businessValue);
  return {
    businessValue: value && {
      sessionCostUsd: value.sessionCostUsd,
      ticketCount: value.ticketCount,
      totalValueUsd: value.total,
    },
    epics: table(
      1,
      (epicKey, list) => ({
        epicKey,
        epicSummary: list[0]?.epicSummary ?? null,
        mergedPrs: mergedOf(list),
        sessionCostUsd: spendOf(list),
        ticketCount: list.length,
      }),
      groupLimit,
    ),
    // Spend ON bug tickets, a rework signal. NOT defect attribution ("this PR caused that
    // bug"), which needs links we do not collect.
    issueTypes: table(2, (issueType, list) => ({
      issueType,
      sessionCostUsd: spendOf(list),
      ticketCount: list.length,
    })),
    projects: table(
      0,
      (projectKey, list) => ({
        mergedPrs: mergedOf(list),
        projectKey,
        projectName: list.find((t) => t.projectName)?.projectName ?? null,
        sessionCostUsd: spendOf(list),
        ticketCount: list.length,
      }),
      groupLimit,
    ),
    storyPoints: points && {
      costPerPoint: points.total > 0 ? points.sessionCostUsd / points.total : null,
      sessionCostUsd: points.sessionCostUsd,
      ticketCount: points.ticketCount,
      totalStoryPoints: points.total,
    },
    tickets: held(ticketRows, countOnly(hidden.items)),
  };
}

// Issue-type names that count as defect work for the bug-share stat — shared
// domain constant so the quality page's SQL and this Set can't diverge.
export { BUG_ISSUE_TYPES } from '@ai-agents-observability/schemas';

export type CommitProvenance = {
  linkedCommits: number;
  sessionsWithCommits: number;
};

// "Merged commits touched by an agent session" — the §10.5-sanctioned substitute
// for LOC-style vanity metrics: it requires the code to have survived review and
// landed on the default branch. Populated by the push webhook (§7.2).
export async function getCommitProvenance(since: Date): Promise<CommitProvenance> {
  const rows = await getPrisma().$queryRaw<
    { linked_commits: bigint; sessions_with_commits: bigint }[]
  >(Prisma.sql`
    SELECT
      COUNT(DISTINCT (repo_id, commit_sha)) AS linked_commits,
      COUNT(DISTINCT session_id)            AS sessions_with_commits
    FROM session_commit_links
    WHERE committed_at >= ${since}
  `);

  return {
    linkedCommits: Number(rows[0]?.linked_commits ?? 0),
    sessionsWithCommits: Number(rows[0]?.sessions_with_commits ?? 0),
  };
}

export type RepoRoiRow = {
  ciCleanRate: number;
  costPerMergedPr: number;
  mergedPrs: number;
  mergedSpendUsd: number;
  repoName: string;
  repoOwner: string;
  revertRate: number;
};

// Per-repo ROI quality: cost per merged PR alongside the outcome signals delivery's
// top-repo table omits (revert rate, CI-clean rate). Ordered by spend so the
// highest-investment repos surface first.
//
// Part of the total PR cost next to it, so a repo with one or two contributors is hidden.
export async function getRoiByRepo(
  since: Date,
  canViewIndividuals: boolean,
  limit = 10,
): Promise<Held<RepoRoiRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      clean_merged_prs: bigint;
      merged_prs: bigint;
      merged_spend: number | null;
      repo_name: string;
      repo_owner: string;
      reverted_prs: bigint;
      user_ids: string[] | null;
    }[]
  >(Prisma.sql`
    SELECT
      ${prPeopleSql(Prisma.sql`pr.state = 'MERGED'`)}                               AS user_ids,
      r.github_owner                                                                 AS repo_owner,
      r.github_name                                                                  AS repo_name,
      COUNT(pr.github_id) FILTER (WHERE pr.state = 'MERGED')                          AS merged_prs,
      COALESCE(SUM(prr.total_cost_usd) FILTER (WHERE pr.state = 'MERGED'), 0)         AS merged_spend,
      COUNT(pr.github_id) FILTER (WHERE pr.reverted_at IS NOT NULL)                   AS reverted_prs,
      COUNT(pr.github_id) FILTER (
        WHERE pr.state = 'MERGED' AND COALESCE(prr.check_failures_count, 0) = 0
      )                                                                              AS clean_merged_prs
    FROM repos r
    JOIN pull_requests pr
      ON pr.repo_id = r.id AND pr.opened_at >= ${since}
    LEFT JOIN pr_rollups prr
      ON prr.repo_id = pr.repo_id AND prr.pr_number = pr.pr_number
    GROUP BY r.id, r.github_owner, r.github_name
    HAVING COUNT(pr.github_id) FILTER (WHERE pr.state = 'MERGED') > 0
    ORDER BY merged_spend DESC
  `);

  const toRow = (row: (typeof rows)[number]): RepoRoiRow => {
    const merged = Number(row.merged_prs);
    const mergedSpend = Number(row.merged_spend ?? 0);
    const clean = Number(row.clean_merged_prs);
    return {
      ciCleanRate: merged > 0 ? clean / merged : 0,
      costPerMergedPr: merged > 0 ? mergedSpend / merged : 0,
      mergedPrs: merged,
      mergedSpendUsd: mergedSpend,
      repoName: row.repo_name,
      repoOwner: row.repo_owner,
      revertRate: merged > 0 ? Number(row.reverted_prs) / merged : 0,
    };
  };
  // The only repo is the total itself.
  return holdBack(rows, canViewIndividuals || rows.length === 1, toRow, {
    limit,
    name: (r) => `${r.repo_owner}/${r.repo_name}`,
  });
}
