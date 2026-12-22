import type { PrismaClient } from '@ai-agents-observability/db';
import {
  type ReportDigest,
  reportCsv,
  reportMarkdown,
} from '@ai-agents-observability/queries/reporting';
import {
  type Held,
  type HiddenGroups,
  hiddenNote,
} from '@ai-agents-observability/queries/small-groups';
import { daysAgo } from '@ai-agents-observability/queries/time';
import {
  asUntrusted,
  isUuid,
  type Panel,
  type ReportOutput,
  type SessionSummary,
  type Untrusted,
} from '@ai-agents-observability/schemas';
import type { z } from 'zod';

import { invalidCursor } from '../registry';

type PanelT = z.infer<typeof Panel>;
type SessionSummaryT = z.infer<typeof SessionSummary>;
type ReportOutputT = z.infer<typeof ReportOutput>;

/**
 * Helpers shared by the `team_*` and `org_*` read tools (task M21). Everything that turns a
 * query result into the catalogue's output shapes lives here so the two groups cannot
 * drift: panels, session summaries, paging and the report envelope.
 */

export const MAX_PANEL_ROWS = 50;
/**
 * Cap for a series whose length the query already bounds (90 days, 7 x 24 hours, a fixed
 * grid of cost/duration cells). Cutting one of these at 50 would drop the newest days or
 * most of the week, so they are returned whole; this is only a backstop.
 */
export const MAX_SERIES_ROWS = 400;

// ── ranges ───────────────────────────────────────────────────────────────────

export type Range = '7d' | '30d' | '90d';

export function rangeDays(range: Range): 7 | 30 | 90 {
  return range === '7d' ? 7 : range === '90d' ? 90 : 30;
}

export function rangeSince(range: Range): Date {
  return daysAgo(rangeDays(range));
}

// ── panels ───────────────────────────────────────────────────────────────────

type Unit = PanelT['columns'][number]['unit'];
type Cell = PanelT['rows'][number][number];

function unitFor(key: string, sample: unknown): Unit {
  if (sample instanceof Date) {
    return 'date';
  }
  if (typeof sample === 'string') {
    return 'text';
  }
  if (typeof sample === 'boolean') {
    return 'text';
  }
  if (/usd|cost|spend|saving/i.test(key)) {
    return 'usd';
  }
  if (/percent/i.test(key)) {
    return 'percent';
  }
  if (/(rate|share|ratio|pct)$/i.test(key)) {
    return 'ratio';
  }
  if (/ms$/i.test(key)) {
    return 'ms';
  }
  if (/tokens?/i.test(key)) {
    return 'tokens';
  }
  if (/score|friction|median/i.test(key)) {
    return 'score';
  }
  return 'count';
}

/**
 * Column keys and labels are derived from query object keys. Keep only identifier
 * characters so a key that happens to be recorded text (a model or tool name) can never
 * reach the trusted `labelString` slot verbatim (review F9).
 */
function cleanKey(key: string): string {
  const cleaned = key.replace(/[^A-Za-z0-9_.:-]/g, '_').slice(0, 200);
  return cleaned.length > 0 ? cleaned : 'value';
}

/** One query value to a panel cell. Every recorded string is wrapped as untrusted. */
export function toCell(value: unknown): Cell {
  if (value === null || value === undefined) {
    return null;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'bigint') {
    return Number(value);
  }
  if (typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string') {
    return asUntrusted(value);
  }
  const decimal = value as { toNumber?: () => number };
  if (typeof decimal.toNumber === 'function') {
    return toCell(decimal.toNumber());
  }
  return asUntrusted(JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v)));
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date);
}

/** What `holdBack` left out of a list. At run time a `Held` list is an array with this on it. */
const hiddenOf = (rows: unknown) => (rows as { hidden?: HiddenGroups }).hidden;

/** A list of rows, also one whose rows were all hidden: its hint has to be told. */
function isTable(v: unknown): v is unknown[] {
  return Array.isArray(v) && (v.some(isPlainObject) || hiddenOf(v) !== undefined);
}

function isScalar(v: unknown): boolean {
  return (
    v === null ||
    v === undefined ||
    typeof v !== 'object' ||
    v instanceof Date ||
    typeof (v as { toNumber?: unknown }).toNumber === 'function'
  );
}

function flattenScalars(obj: Record<string, unknown>, prefix = ''): [string, unknown][] {
  const out: [string, unknown][] = [];
  for (const [k, v] of Object.entries(obj)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (isScalar(v)) {
      out.push([key, v]);
    } else if (isPlainObject(v)) {
      out.push(...flattenScalars(v, key));
    }
  }
  return out;
}

/** Join the hints that are present, within the `labelString` limit. */
function joinHints(...hints: (string | undefined)[]): { hint?: string } {
  const hint = hints.filter(Boolean).join(' ').slice(0, 200);
  return hint ? { hint } : {};
}

/** Said whenever rows are left out: `truncated` alone does not tell how much is missing. */
const cutHint = (total: number, max: number) =>
  total > max ? `Showing the first ${max} of ${total} rows.` : undefined;

/** An array of plain objects, rendered with the union of their scalar keys. */
function rowsPanel(
  view: string,
  rows: unknown[],
  hint?: string,
  maxRows: number = MAX_PANEL_ROWS,
): PanelT {
  const objects = rows.filter(isPlainObject);
  const held = hiddenNote(hiddenOf(rows)) ?? undefined;
  const flat = objects.map((o) => new Map(flattenScalars(o)));
  const keys: string[] = [];
  const sample = new Map<string, unknown>();
  for (const row of flat) {
    for (const [k, v] of row) {
      if (!keys.includes(k)) {
        keys.push(k);
      }
      if (v !== null && v !== undefined && !sample.has(k)) {
        sample.set(k, v);
      }
    }
  }
  const capped = flat.slice(0, maxRows);
  const truncated = flat.length > maxRows;
  const columns = keys.slice(0, 40).map((k) => ({
    key: cleanKey(k),
    label: cleanKey(k),
    unit: unitFor(k, sample.get(k)),
  }));
  return {
    columns,
    ...joinHints(cutHint(flat.length, maxRows), held, hint),
    rows: capped.map((row) => keys.slice(0, 40).map((k) => toCell(row.get(k)))),
    truncated,
    view: cleanKey(view),
  };
}

function keyValuePanel(view: string, obj: Record<string, unknown>, hint?: string): PanelT {
  const entries = flattenScalars(obj);
  return {
    columns: [
      { key: 'metric', label: 'metric', unit: 'text' },
      { key: 'value', label: 'value', unit: 'text' },
    ],
    ...joinHints(cutHint(entries.length, MAX_PANEL_ROWS), hint),
    rows: entries.slice(0, MAX_PANEL_ROWS).map(([k, v]) => [asUntrusted(k), toCell(v)]),
    truncated: entries.length > MAX_PANEL_ROWS,
    view: cleanKey(view),
  };
}

/**
 * Any query result as one panel. An array of objects becomes a table; an object with a
 * list inside becomes that list (the largest one; the others are named in the hint); a
 * plain object becomes a metric/value table.
 */
export function toPanel(view: string, data: unknown, hint?: string): PanelT {
  if (Array.isArray(data)) {
    return rowsPanel(view, data, hint);
  }
  if (!isPlainObject(data)) {
    return keyValuePanel(view, { value: data }, hint);
  }
  const lists = Object.entries(data)
    .filter(([, v]) => isTable(v))
    .sort((a, b) => (b[1] as unknown[]).length - (a[1] as unknown[]).length);
  if (lists.length === 0) {
    return keyValuePanel(view, data, hint);
  }
  const [[mainKey, main]] = lists as [[string, unknown[]]];
  const others = lists
    .slice(1)
    .map(([k]) => k)
    .join(', ');
  const note = others ? `Other sections not shown: ${others}`.slice(0, 200) : undefined;
  return rowsPanel(`${view}`, main, hint ?? note ?? `Section: ${mainKey}`.slice(0, 200));
}

/** A bounded series as one panel, returned whole (see `MAX_SERIES_ROWS`). */
export function toSeriesPanel(
  view: string,
  data: unknown[] | Held<unknown>,
  hint?: string,
): PanelT {
  return rowsPanel(view, data as unknown[], hint, MAX_SERIES_ROWS);
}

/**
 * `toPanel`, plus what it leaves out: when the result is an object with a list, its totals
 * and its other lists come back as `extra_panels`.
 */
export function toPanelWithExtras(
  view: string,
  data: unknown,
  hint?: string,
): PanelT & { extra_panels?: PanelT[] } {
  if (!isPlainObject(data)) {
    return toPanel(view, data, hint);
  }
  const all = toPanels(view, data);
  const lists = all.filter((p) => p.view.startsWith(`${cleanKey(view)}.`));
  const main = lists.reduce<PanelT | undefined>(
    (best, p) => (best && best.rows.length >= p.rows.length ? best : p),
    undefined,
  );
  if (!main) {
    return toPanel(view, data, hint);
  }
  const extra = all.filter((p) => p !== main);
  return {
    ...main,
    ...joinHints(main.hint, hint, extra.length > 0 ? 'More in extra_panels.' : undefined),
    view: cleanKey(view),
    ...(extra.length > 0 ? { extra_panels: extra } : {}),
  };
}

/** Panels for an object whose scalar part and each list are separately useful. */
export function toPanels(view: string, data: Record<string, unknown>, hint?: string): PanelT[] {
  const scalars = Object.fromEntries(flattenScalars(data));
  const panels: PanelT[] = [];
  if (Object.keys(scalars).length > 0) {
    panels.push(keyValuePanel(view, scalars, hint));
  }
  for (const [k, v] of Object.entries(data)) {
    if (isTable(v)) {
      panels.push(rowsPanel(`${view}.${k}`, v));
    }
  }
  return panels;
}

export function emptyPanel(view: string, hint?: string): PanelT {
  return { columns: [], ...(hint ? { hint } : {}), rows: [], truncated: false, view };
}

// ── sessions ─────────────────────────────────────────────────────────────────

/** A malformed id and a missing one answer the same way (404 parity). */
export { isUuid };

export type SessionRowForSummary = {
  agentType: string;
  endedAt: Date | null;
  frictionScore: number | null;
  gitBranch: string | null;
  repo: { githubName: string; githubOwner: string } | null;
  sessionId: string;
  shapeLabel: string | null;
  startedAt: Date;
  status: string;
  toolCallCount: number;
  totalCostUsd: unknown;
  totalInputTokens: bigint | number;
  totalOutputTokens: bigint | number;
  user?: { displayName: string | null; githubLogin: string | null; id?: string } | null;
  userId: string;
  userMessageCount: number;
};

const SHAPES = new Set([
  'exploratory',
  'focused-edit',
  'debugging',
  'planning',
  'multi-tool',
  'minimal',
]);

function numericOf(value: unknown): string {
  const n = Number(
    typeof value === 'object' && value !== null && 'toString' in value
      ? (value as { toString(): string }).toString()
      : value,
  );
  return Number.isFinite(n) ? String(n) : '0';
}

/**
 * Who a row belongs to, for a caller already allowed to know. `display_name` falls back to
 * the email when the account has neither a login nor a name, so nobody is anonymous.
 */
export function personRef(
  userId: string,
  user:
    | { displayName: string | null; email?: string | null; githubLogin: string | null }
    | null
    | undefined,
) {
  const name = user?.displayName || (user?.githubLogin ? null : user?.email);
  return {
    display_name: name ? asUntrusted(name) : null,
    login: user?.githubLogin ? asUntrusted(user.githubLogin) : null,
    user_id: userId,
  };
}

export function sessionSummaryOf(row: SessionRowForSummary, withOwner: boolean): SessionSummaryT {
  return {
    agent_type: row.agentType as SessionSummaryT['agent_type'],
    branch: row.gitBranch ? asUntrusted(row.gitBranch) : null,
    cost_usd: numericOf(row.totalCostUsd),
    ended_at: row.endedAt ? row.endedAt.toISOString() : null,
    friction_score: row.frictionScore,
    input_tokens: String(row.totalInputTokens),
    output_tokens: String(row.totalOutputTokens),
    ...(withOwner ? { owner: personRef(row.userId, row.user) } : {}),
    repo: row.repo ? asUntrusted(`${row.repo.githubOwner}/${row.repo.githubName}`) : null,
    session_id: row.sessionId,
    shape:
      row.shapeLabel && SHAPES.has(row.shapeLabel)
        ? (row.shapeLabel as SessionSummaryT['shape'])
        : null,
    started_at: row.startedAt.toISOString(),
    status: row.status as SessionSummaryT['status'],
    title: null,
    tool_calls: row.toolCallCount,
    turns: row.userMessageCount,
  };
}

export const SESSION_SUMMARY_INCLUDE = {
  repo: { select: { githubName: true, githubOwner: true } },
  user: { select: { displayName: true, email: true, githubLogin: true, id: true } },
} as const;

/** Load summaries for already-authorised session ids, keeping the given order. */
export async function hydrateSummaries(
  db: PrismaClient,
  ids: string[],
  withOwner: boolean,
): Promise<SessionSummaryT[]> {
  if (ids.length === 0) {
    return [];
  }
  const rows = (await db.session.findMany({
    include: SESSION_SUMMARY_INCLUDE,
    // run-kind-exempt: hydrating ids a guarded query already selected; filtering again
    // would only drop rows the caller was authorised to see.
    where: { sessionId: { in: ids } },
  })) as unknown as SessionRowForSummary[];
  const byId = new Map(rows.map((r) => [r.sessionId, r]));
  return ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [sessionSummaryOf(row, withOwner)] : [];
  });
}

// ── paging ───────────────────────────────────────────────────────────────────

export type OffsetCursor = { page: number; skip: number };

/**
 * Page a page-numbered query (fixed page size) with an arbitrary `limit`. The cursor is
 * `{page, skip}`, signed and bound to this call's filters by `ctx.cursor`.
 */
export async function pageBy<T>(
  ctx: { cursor: { decode<X>(t: string): Promise<X>; encode(p: unknown): Promise<string> } },
  cursor: string | undefined,
  limit: number,
  pageSize: number,
  fetchPage: (page: number) => Promise<{ rows: T[]; total: number }>,
): Promise<{ items: T[]; next: string | null }> {
  let page = 1;
  let skip = 0;
  if (cursor) {
    let decoded: OffsetCursor;
    try {
      decoded = await ctx.cursor.decode<OffsetCursor>(cursor);
    } catch {
      throw invalidCursor();
    }
    if (
      !Number.isSafeInteger(decoded.page) ||
      decoded.page < 1 ||
      !Number.isSafeInteger(decoded.skip) ||
      decoded.skip < 0 ||
      decoded.skip >= pageSize
    ) {
      throw invalidCursor();
    }
    page = decoded.page;
    skip = decoded.skip;
  }
  const { rows, total } = await fetchPage(page);
  const items = rows.slice(skip, skip + limit);
  const end = skip + items.length;
  let next: OffsetCursor | null = null;
  if (end < rows.length) {
    next = { page, skip: end };
  } else if (page * pageSize < total && rows.length === pageSize) {
    next = { page: page + 1, skip: 0 };
  }
  return { items, next: next ? await ctx.cursor.encode(next) : null };
}

// ── reports ──────────────────────────────────────────────────────────────────

export type { Untrusted };

/**
 * The report envelope for a digest. `json` carries panels (metrics, top models, top tools
 * and the analytics series); `md`/`csv` carry the rendered text as one untrusted value.
 */
export function reportOutput(
  digest: ReportDigest,
  format: 'json' | 'md' | 'csv',
  range: Range,
): ReportOutputT {
  if (format === 'md') {
    return { format, range, text: asUntrusted(reportMarkdown(digest)) };
  }
  if (format === 'csv') {
    return { format, range, text: asUntrusted(reportCsv(digest)) };
  }
  const panels: PanelT[] = [
    toPanel('metrics', digest.metrics),
    toPanel('top_models', digest.topModels),
    toPanel('top_tools', digest.topTools),
  ];
  if (digest.notes.length > 0) {
    panels.push(
      toPanel(
        'notes',
        digest.notes.map((note) => ({ note })),
      ),
    );
  }
  if (digest.analytics) {
    panels.push(
      toSeriesPanel('trends', digest.analytics.trends),
      toSeriesPanel('concurrency', digest.analytics.concurrency),
      toSeriesPanel('heatmap', digest.analytics.heatmap),
      toSeriesPanel('cost_duration', digest.analytics.scatter),
    );
  }
  return { format, json: panels, range };
}
