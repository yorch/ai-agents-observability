import { Prisma } from '@ai-agents-observability/db';
import { getPrisma } from './db';

// Shortest query we'll run — guards against pathological full-index scans and
// gives a clean user-facing message instead of a Postgres error.
export const MIN_QUERY_LENGTH = 2;

// `ts_headline` does NOT HTML-escape the surrounding text — it only wraps matched
// terms. Since excerpts are rendered with dangerouslySetInnerHTML, returning raw
// ts_headline output would be an XSS vector (a transcript containing `<script>`
// or `onerror=` would execute). So we tell ts_headline to mark matches with
// non-HTML control-char sentinels, then HTML-escape the whole excerpt and swap
// the sentinels for safe `<mark>` tags in `highlightExcerpt`.
// Control-char sentinels (STX/ETX) — impossible in normal transcript text and
// survive HTML-escaping untouched, so they reliably mark match boundaries.
const HL_START = String.fromCharCode(2);
const HL_STOP = String.fromCharCode(3);
const HEADLINE_OPTS = `StartSel=${HL_START}, StopSel=${HL_STOP}, MaxWords=40, MinWords=15, ShortWord=3`;

function escapeHtml(s: string): string {
  return s
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** Escape transcript text, then restore the match sentinels as `<mark>` tags. */
function highlightExcerpt(raw: string): string {
  return escapeHtml(raw).replaceAll(HL_START, '<mark>').replaceAll(HL_STOP, '</mark>');
}

export type TranscriptMatch = {
  excerpt: string;
  githubLogin: string | null;
  messageIdx: number;
  /** The `ts_headline` text with the match sentinels still in it, not HTML-escaped. */
  rawHeadline: string;
  repoName: string | null;
  role: string;
  /** `ts_rank` of the matched message for the query. */
  score: number;
  sessionId: string;
  startedAt: Date;
  ts: Date | null;
  /** The session's owner: whose words the excerpt is. A caller showing it to someone else audits against this. */
  userId: string;
};

/**
 * Who a transcript search is being run on behalf of.
 *
 * `where` is a SQL predicate fragment that constrains which sessions are
 * searchable — supplied by each caller so scoping is ALWAYS part of the query,
 * never a post-fetch JS filter (org search = transcript-sharing opt-in; /me search
 * = own `user_id`).
 *
 * `runKind` is a separate axis and must be chosen deliberately, which is why it has
 * no default. P13-002 keeps CI and eval runs out of *aggregates about people* —
 * that is a statement about populations, and it does not follow that a developer
 * should be unable to grep their own eval run for the error message they remember
 * seeing. Own-data search is a retrieval tool over rows the caller already owns, so
 * it sees every run; org-wide search stays on the interactive population, matching
 * every other cross-user surface.
 */
export type TranscriptSearchScope = {
  runKind: 'interactive-only' | 'every-run';
  where: Prisma.Sql;
};

/**
 * Shared transcript FTS core. Runs `plainto_tsquery` against the `transcript_index`
 * GIN index and returns `ts_headline` excerpts ranked by relevance.
 *
 * `query` must be trimmed and ≥ MIN_QUERY_LENGTH; callers guard.
 */
export async function searchTranscriptMatches(
  query: string,
  scope: TranscriptSearchScope,
  limit = 20,
): Promise<TranscriptMatch[]> {
  const prisma = getPrisma();
  // The one read whose run-kind scope is chosen by the caller, so it switches
  // the *relation* rather than adding a predicate (P13-012). Both branches are
  // fully-literal `Prisma.sql`, so no identifier is interpolated into SQL.
  const sessionRelation =
    scope.runKind === 'interactive-only'
      ? Prisma.sql`interactive_sessions s`
      : Prisma.sql`sessions s`;
  const rows = await prisma.$queryRaw<
    {
      content_text: string;
      github_login: string | null;
      github_name: string | null;
      github_owner: string | null;
      message_idx: number;
      rank: number | string | null;
      role: string;
      session_id: string;
      started_at: Date;
      ts: Date | null;
      user_id: string;
    }[]
  >(Prisma.sql`
    SELECT
      ti.session_id::text          AS session_id,
      ti.message_idx,
      ti.role,
      ti.ts,
      ts_rank(ti.content_tsv, plainto_tsquery('english', ${query})) AS rank,
      s.started_at,
      s.user_id::text              AS user_id,
      u.github_login,
      r.github_owner,
      r.github_name,
      ts_headline('english', ti.content_text,
        plainto_tsquery('english', ${query}), ${HEADLINE_OPTS}
      )                            AS content_text
    -- run-kind-exempt: the relation is chosen by the caller — see
    -- TranscriptSearchScope. Org search joins interactive_sessions; own-data
    -- search joins the base sessions table so a developer can still find their
    -- own CI and eval transcripts.
    FROM transcript_index ti
    JOIN ${sessionRelation} ON s.session_id = ti.session_id
    JOIN users u ON u.id = s.user_id
    LEFT JOIN repos r ON r.id = s.repo_id
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE ti.content_tsv @@ plainto_tsquery('english', ${query})
      AND u.deactivated_at IS NULL
      ${scope.where}
    ORDER BY ts_rank(ti.content_tsv, plainto_tsquery('english', ${query})) DESC
    LIMIT ${limit}
  `);

  return rows.map((r) => ({
    excerpt: highlightExcerpt(r.content_text),
    githubLogin: r.github_login,
    messageIdx: r.message_idx,
    rawHeadline: r.content_text,
    repoName: r.github_owner && r.github_name ? `${r.github_owner}/${r.github_name}` : null,
    role: r.role,
    score: Number(r.rank ?? 0),
    sessionId: r.session_id,
    startedAt: r.started_at,
    ts: r.ts,
    userId: r.user_id,
  }));
}

const OWN_PAGE_SIZE = 20;
const MAX_EXCERPTS_PER_SESSION = 3;
// Upper bound on matched messages fetched in one pass. Generous for a single
// user's own transcripts; if a query ever saturates this, `total` is a floor and
// later pages may under-count — acceptable for personal search.
const OWN_FETCH_LIMIT = 300;

export type TranscriptSessionMatch = {
  excerpts: { excerpt: string; role: string; ts: Date | null }[];
  repoName: string | null;
  sessionId: string;
  startedAt: Date;
};

export type OwnTranscriptSearch = {
  page: number;
  pageSize: number;
  sessions: TranscriptSessionMatch[];
  total: number;
};

/**
 * Per-user transcript search, scoped in SQL to the caller's own sessions
 * (`s.user_id = $userId` — cross-user leakage is structurally impossible). Groups
 * matches by session, keeps the top ≤3 excerpts per session (matches arrive
 * rank-ordered), and paginates the resulting sessions 20 per page.
 *
 * Searches every run kind. These are the caller's own transcripts, and silently
 * hiding their CI and eval sessions from search — with no filter shown and no
 * empty-state explaining it — reads as "the search is broken", not as a policy.
 */
export async function searchOwnTranscripts(
  userId: string,
  query: string,
  page = 1,
): Promise<OwnTranscriptSearch> {
  const q = query.trim();
  if (q.length < MIN_QUERY_LENGTH) {
    return { page: Math.max(1, page), pageSize: OWN_PAGE_SIZE, sessions: [], total: 0 };
  }

  const matches = await searchTranscriptMatches(
    q,
    { runKind: 'every-run', where: Prisma.sql`AND s.user_id = ${userId}::uuid` },
    OWN_FETCH_LIMIT,
  );

  // Group preserving rank order (matches are ordered by ts_rank DESC, so the
  // first session seen is the best-ranked).
  const bySession = new Map<string, TranscriptSessionMatch>();
  for (const m of matches) {
    let entry = bySession.get(m.sessionId);
    if (!entry) {
      entry = {
        excerpts: [],
        repoName: m.repoName,
        sessionId: m.sessionId,
        startedAt: m.startedAt,
      };
      bySession.set(m.sessionId, entry);
    }
    if (entry.excerpts.length < MAX_EXCERPTS_PER_SESSION) {
      entry.excerpts.push({ excerpt: m.excerpt, role: m.role, ts: m.ts });
    }
  }

  const all = [...bySession.values()];
  const safePage = Math.max(1, page);
  const start = (safePage - 1) * OWN_PAGE_SIZE;
  return {
    page: safePage,
    pageSize: OWN_PAGE_SIZE,
    sessions: all.slice(start, start + OWN_PAGE_SIZE),
    total: all.length,
  };
}

export type OwnTranscriptHit = {
  /** Plain text: the matched passage, with no highlight markup. */
  excerpt: string;
  /** The matched message's index in the transcript index. */
  messageIdx: number;
  /** Relevance for the query (`ts_rank`; higher is better). */
  score: number;
  sessionId: string;
};

/**
 * Ranked own-transcript hits for the MCP search tool: one row per matched message, best first,
 * scoped in SQL to the caller's own sessions (every run kind, like `searchOwnTranscripts`).
 * Excerpts are plain text. `query` is trimmed here; under `MIN_QUERY_LENGTH` returns nothing.
 */
export async function searchOwnTranscriptHits(
  userId: string,
  query: string,
  limit: number,
): Promise<OwnTranscriptHit[]> {
  const q = query.trim();
  if (q.length < MIN_QUERY_LENGTH) {
    return [];
  }
  const matches = await searchTranscriptMatches(
    q,
    { runKind: 'every-run', where: Prisma.sql`AND s.user_id = ${userId}::uuid` },
    limit,
  );
  return matches.map((m) => ({
    excerpt: m.rawHeadline.replaceAll(HL_START, '').replaceAll(HL_STOP, ''),
    messageIdx: m.messageIdx,
    score: m.score,
    sessionId: m.sessionId,
  }));
}
