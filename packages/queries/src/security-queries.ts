import { Prisma, toolCallsSql } from '@ai-agents-observability/db';
import { PERSONAL_DATA_CLASSES, SECRET_CLASSES } from '@ai-agents-observability/redaction';

import { getPrisma } from './db';
import { groupIsShown, type Held, holdBack } from './small-groups';

// Security & compliance queries (org scope). These surface the AI-agent data-flow
// signals the platform already captures but never displayed: which powerful tool
// categories ran and where, which external services (MCP servers) were reached,
// and unusually large data movements. Every event-derived query is visibility-
// scoped exactly like the other org aggregates (only users who share metadata
// with the org contribute; conservative default true when no policy row exists),
// so the security surface never leaks an opted-out developer's activity.

const ORG_VISIBLE = Prisma.sql`
  JOIN users u ON u.id = e.user_id AND u.deactivated_at IS NULL
  LEFT JOIN visibility_policies vp ON vp.user_id = u.id
`;
const ORG_VISIBLE_FILTER = Prisma.sql`COALESCE(vp.share_metadata_with_org, true) = true`;

// Tool categories that represent real exposure surface: code execution, network
// egress, filesystem writes, and MCP calls. fs_read/search are lower-risk and
// tracked but not flagged.
export type CategoryExposureRow = {
  category: string;
  distinctRepos: number;
  distinctUsers: number;
  totalCalls: number;
};

export async function getCategoryExposure(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<CategoryExposureRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      category: string | null;
      distinct_repos: bigint;
      distinct_users: bigint;
      total_calls: bigint;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      e.tool_category                              AS category,
      ARRAY_AGG(DISTINCT e.user_id::text)          AS user_ids,
      COUNT(*)                                     AS total_calls,
      COUNT(DISTINCT e.user_id)                    AS distinct_users,
      COUNT(DISTINCT s.repo_id)                    AS distinct_repos
    FROM ${toolCallsSql(Prisma.sql`ts >= ${since} AND tool_category IS NOT NULL`)} e
    ${ORG_VISIBLE}
    JOIN interactive_sessions s ON s.session_id = e.session_id
    WHERE ${ORG_VISIBLE_FILTER}
    GROUP BY e.tool_category
    ORDER BY total_calls DESC
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      category: r.category ?? 'other',
      distinctRepos: Number(r.distinct_repos),
      distinctUsers: Number(r.distinct_users),
      totalCalls: Number(r.total_calls),
    }),
    { name: (r) => r.category ?? 'other' },
  );
}

// Per-repo breakdown of the highest-risk categories (exec + web). A repo with
// heavy code-execution or network egress is where an AI data-exposure review
// should start.
export type RepoExposureRow = {
  execCalls: number;
  repoName: string;
  webCalls: number;
  writeCalls: number;
};

export async function getRepoExposure(
  since: Date,
  canViewIndividuals: boolean,
  limit = 15,
): Promise<Held<RepoExposureRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      exec_calls: bigint;
      repo_name: string | null;
      user_ids: string[];
      web_calls: bigint;
      write_calls: bigint;
    }[]
  >(Prisma.sql`
    -- Work outside a repo is part of the calls per category on the same page.
    SELECT
      r.github_owner || '/' || r.github_name                     AS repo_name,
      ARRAY_AGG(DISTINCT e.user_id::text)                        AS user_ids,
      COUNT(*) FILTER (WHERE e.tool_category = 'exec')            AS exec_calls,
      COUNT(*) FILTER (WHERE e.tool_category = 'web')             AS web_calls,
      COUNT(*) FILTER (WHERE e.tool_category = 'fs_write')        AS write_calls
    FROM ${toolCallsSql(Prisma.sql`
      ts >= ${since} AND tool_category IN ('exec', 'web', 'fs_write')
    `)} e
    ${ORG_VISIBLE}
    JOIN interactive_sessions s ON s.session_id = e.session_id
    LEFT JOIN repos r ON r.id = s.repo_id
    WHERE ${ORG_VISIBLE_FILTER}
    GROUP BY r.github_owner, r.github_name
    ORDER BY (COUNT(*) FILTER (WHERE e.tool_category = 'exec')
              + COUNT(*) FILTER (WHERE e.tool_category = 'web')) DESC
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      execCalls: Number(r.exec_calls),
      repoName: r.repo_name ?? 'unknown',
      webCalls: Number(r.web_calls),
      writeCalls: Number(r.write_calls),
    }),
    {
      isRest: (r) => r.repo_name === null || Number(r.exec_calls) + Number(r.web_calls) === 0,
      limit,
      name: (r) => r.repo_name ?? '',
    },
  );
}

// External egress map: every MCP server is a distinct external service the agent
// reached on behalf of a developer — a data-egress point worth an inventory for
// security review. Spread across users/repos shows blast radius.
export type EgressServerRow = {
  distinctRepos: number;
  distinctUsers: number;
  server: string;
  totalCalls: number;
  totalOutputBytes: number;
};

export async function getEgressServers(
  since: Date,
  canViewIndividuals: boolean,
): Promise<Held<EgressServerRow>> {
  const rows = await getPrisma().$queryRaw<
    {
      distinct_repos: bigint;
      distinct_users: bigint;
      server: string;
      total_calls: bigint;
      total_output_bytes: string | null;
      user_ids: string[];
    }[]
  >(Prisma.sql`
    SELECT
      e.mcp_server                                 AS server,
      ARRAY_AGG(DISTINCT e.user_id::text)          AS user_ids,
      COUNT(*)                                     AS total_calls,
      COUNT(DISTINCT e.user_id)                    AS distinct_users,
      COUNT(DISTINCT s.repo_id)                    AS distinct_repos,
      COALESCE(SUM(e.tool_output_bytes), 0)::text  AS total_output_bytes
    FROM ${toolCallsSql(Prisma.sql`ts >= ${since} AND mcp_server IS NOT NULL`)} e
    ${ORG_VISIBLE}
    JOIN interactive_sessions s ON s.session_id = e.session_id
    WHERE ${ORG_VISIBLE_FILTER}
    GROUP BY e.mcp_server
    ORDER BY total_calls DESC
  `);
  return holdBack(
    rows,
    canViewIndividuals,
    (r) => ({
      distinctRepos: Number(r.distinct_repos),
      distinctUsers: Number(r.distinct_users),
      server: r.server,
      totalCalls: Number(r.total_calls),
      totalOutputBytes: Number(r.total_output_bytes ?? 0),
    }),
    { limit: 100, name: (r) => r.server },
  );
}

// Large data-movement anomalies: the biggest single tool outputs on network /
// MCP / file-read categories. Outsized reads on `web`/`mcp` in a session are the
// data-exfiltration-shaped signal §3.7 calls out — not proof of anything, but the
// rows a reviewer should look at first. Hashes/sizes only; no content is stored.
export type LargeOutputRow = {
  category: string | null;
  outputBytes: number;
  repoName: string | null;
  sessionId: string;
  toolName: string | null;
  ts: Date;
};

export type RedactionClassRow = {
  redactionClass: string;
  sessionCount: number;
};

export type RedactionSummary = {
  /** Secrets only: personal data is counted apart. */
  classes: Held<RedactionClassRow>;
  /** Null: hidden, as below. */
  sessionsWithPersonalData: number | null;
  /** Null: hidden, because they are one or two developers' sessions. */
  sessionsWithSecrets: number | null;
  totalSessionsWithTranscript: number;
};

const hasClassOf = (classes: string[]) => Prisma.sql`s.redaction_flags && ${classes}::text[]`;

// Secret-exposure signal: sessions whose shipped transcript matched a secret
// class (e.g. an AWS key, a GitHub PAT), grouped by class. Sessions with personal data
// (email addresses) are most of them and say nothing about secrets, so they are one
// separate number. Visibility-scoped to
// org-metadata sharers. Transcripts stored by an older version need one run of the
// backfill-redaction job before they count here.
export async function getRedactionExposure(
  since: Date,
  canViewIndividuals: boolean,
): Promise<RedactionSummary> {
  const prisma = getPrisma();
  const hasSecret = hasClassOf(SECRET_CLASSES);
  const hasPersonal = hasClassOf(PERSONAL_DATA_CLASSES);
  const [classRows, totals] = await Promise.all([
    prisma.$queryRaw<
      { redaction_class: string; session_count: bigint; user_ids: string[] }[]
    >(Prisma.sql`
      SELECT flag AS redaction_class, COUNT(DISTINCT s.session_id) AS session_count,
             ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      CROSS JOIN LATERAL unnest(s.redaction_flags) AS flag
      WHERE s.started_at >= ${since}
        AND flag = ANY(${SECRET_CLASSES}::text[])
        AND COALESCE(vp.share_metadata_with_org, true) = true
      GROUP BY flag
      ORDER BY session_count DESC
    `),
    prisma.$queryRaw<
      {
        personal_users: bigint;
        secret_users: bigint;
        sessions_with_personal: bigint;
        sessions_with_secrets: bigint;
        total_with_transcript: bigint;
      }[]
    >(Prisma.sql`
      SELECT
        COUNT(*) FILTER (WHERE ${hasSecret})                             AS sessions_with_secrets,
        COUNT(DISTINCT s.user_id) FILTER (WHERE ${hasSecret})            AS secret_users,
        COUNT(*) FILTER (WHERE ${hasPersonal})                           AS sessions_with_personal,
        COUNT(DISTINCT s.user_id) FILTER (WHERE ${hasPersonal})          AS personal_users,
        COUNT(*) FILTER (WHERE s.transcript_s3_key IS NOT NULL)          AS total_with_transcript
      FROM interactive_sessions s
      JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
      LEFT JOIN visibility_policies vp ON vp.user_id = u.id
      WHERE s.started_at >= ${since}
        AND COALESCE(vp.share_metadata_with_org, true) = true
    `),
  ]);
  const secretUsers = Number(totals[0]?.secret_users ?? 0);
  const personalUsers = Number(totals[0]?.personal_users ?? 0);
  return {
    classes: holdBack(
      classRows,
      canViewIndividuals,
      (r) => ({ redactionClass: r.redaction_class, sessionCount: Number(r.session_count) }),
      { name: (r) => r.redaction_class },
    ),
    sessionsWithPersonalData: groupIsShown(personalUsers, canViewIndividuals)
      ? Number(totals[0]?.sessions_with_personal ?? 0)
      : null,
    sessionsWithSecrets: groupIsShown(secretUsers, canViewIndividuals)
      ? Number(totals[0]?.sessions_with_secrets ?? 0)
      : null,
    totalSessionsWithTranscript: Number(totals[0]?.total_with_transcript ?? 0),
  };
}

export type RecentSecretExposureRow = {
  agentType: string;
  redactionClasses: string[];
  repoName: string | null;
  sessionId: string;
  startedAt: Date;
};

// Recent sessions whose shipped transcript matched a secret class — the
// detail rows behind the "Secret exposure by class" aggregate. Visibility-scoped
// like the other security queries; ordered most-recent first.
export async function getRecentSecretExposures(
  since: Date,
  /** Each row is one session, so an aggregate viewer gets none. */
  canViewIndividuals: boolean,
  limit = 15,
): Promise<RecentSecretExposureRow[]> {
  if (!canViewIndividuals) {
    return [];
  }
  const rows = await getPrisma().$queryRaw<
    {
      agent_type: string;
      redaction_classes: string[];
      repo_name: string | null;
      session_id: string;
      started_at: Date;
    }[]
  >(Prisma.sql`
    SELECT
      s.session_id::text                                            AS session_id,
      s.agent_type                                                  AS agent_type,
      s.redaction_flags                                             AS redaction_classes,
      s.started_at                                                  AS started_at,
      CASE WHEN r.github_owner IS NOT NULL
           THEN r.github_owner || '/' || r.github_name END          AS repo_name
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    LEFT JOIN repos r ON r.id = s.repo_id
    WHERE s.started_at >= ${since}
      AND ${hasClassOf(SECRET_CLASSES)}
      AND COALESCE(vp.share_metadata_with_org, true) = true
    ORDER BY s.started_at DESC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    agentType: r.agent_type,
    // Prisma's pg adapter usually deserializes text[] into string[], but
    // defend against a raw Postgres array literal ("{a,b}") slipping through.
    redactionClasses: Array.isArray(r.redaction_classes)
      ? r.redaction_classes.filter((c) => SECRET_CLASSES.includes(c))
      : [],
    repoName: r.repo_name,
    sessionId: r.session_id,
    startedAt: r.started_at,
  }));
}

export async function getLargeOutputEvents(
  since: Date,
  /** Each row is one session, so an aggregate viewer gets none. */
  canViewIndividuals: boolean,
  limit = 20,
): Promise<LargeOutputRow[]> {
  if (!canViewIndividuals) {
    return [];
  }
  const rows = await getPrisma().$queryRaw<
    {
      output_bytes: number | null;
      repo_name: string | null;
      session_id: string;
      tool_category: string | null;
      tool_name: string | null;
      ts: Date;
    }[]
  >(Prisma.sql`
    SELECT
      e.session_id::text                                          AS session_id,
      e.tool_name                                                 AS tool_name,
      e.tool_category                                             AS tool_category,
      e.tool_output_bytes                                         AS output_bytes,
      e.ts                                                        AS ts,
      CASE WHEN r.github_owner IS NOT NULL
           THEN r.github_owner || '/' || r.github_name END        AS repo_name
    -- run-kind-exempt: the INNER JOIN to the guarded sessions scan below drops
    -- every event whose session is not INTERACTIVE, so a second filter on the
    -- events scan would be redundant.
    FROM interactive_events e
    ${ORG_VISIBLE}
    JOIN interactive_sessions s   ON s.session_id = e.session_id
    LEFT JOIN repos r ON r.id = s.repo_id
    WHERE e.ts >= ${since}
      AND e.tool_output_bytes IS NOT NULL
      AND e.tool_category IN ('web', 'mcp', 'fs_read')
      AND ${ORG_VISIBLE_FILTER}
    ORDER BY e.tool_output_bytes DESC
    LIMIT ${limit}
  `);
  return rows.map((r) => ({
    category: r.tool_category,
    outputBytes: Number(r.output_bytes ?? 0),
    repoName: r.repo_name,
    sessionId: r.session_id,
    toolName: r.tool_name,
    ts: r.ts,
  }));
}
