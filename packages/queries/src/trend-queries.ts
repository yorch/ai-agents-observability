import { Prisma } from '@ai-agents-observability/db';
import { getPrisma } from './db';
import { endOfUtcDay, holdDays, sessionDayPlan, trendDayName, utcDay } from './hidden-days';
import { modelUsageSql, ORG_SESSIONS } from './model-usage';
import { type Held, isSmall } from './small-groups';

export { trendDayName };

export type TrendModelPoint = { costUsd: number; model: string; sessionCount: number };
export type ScopedTrendPoint = {
  day: Date;
  costUsd: number;
  sessionCount: number;
  models: TrendModelPoint[];
};

export type ConcurrencyPoint = {
  day: Date;
  sessionCount: number;
  peakConcurrent: number;
  parallelSessionCount: number;
  parallelShare: number;
};

type SessionInterval = { startedAt: Date; endedAt: Date; userId?: string };
export type TrendOptions = {
  repo?: string | undefined;
  until?: Date | undefined;
  timezone?: string | undefined;
};

function repoFilter(alias: string, repo?: string) {
  return repo
    ? Prisma.sql`AND EXISTS (SELECT 1 FROM repos r WHERE r.id = ${Prisma.raw(`${alias}.repo_id`)} AND CONCAT(r.github_owner, '/', r.github_name) = ${repo})`
    : Prisma.empty;
}

/**
 * The repos a trends scope can filter by, as the `owner/name` strings
 * `repoFilter` matches on.
 *
 * The repo filter was plumbed through every trend query and carried in a hidden
 * form input, but nothing in the app ever produced a `?repo=` link — so it was
 * reachable only by typing one. This is the list the picker is built from.
 * `userIds` undefined means org scope (every org-sharing user).
 */
export async function listTrendRepos(userIds?: string[]): Promise<string[]> {
  if (userIds && userIds.length === 0) {
    return [];
  }
  const scope = userIds
    ? Prisma.sql`AND s.user_id IN (${Prisma.join(userIds.map((id) => Prisma.sql`${id}::uuid`))})`
    : Prisma.sql`AND COALESCE(vp.share_metadata_with_org, true) = true`;
  const rows = await getPrisma().$queryRaw<{ full_name: string }[]>(Prisma.sql`
    SELECT DISTINCT CONCAT(r.github_owner, '/', r.github_name) AS full_name
    FROM interactive_sessions s
    JOIN repos r ON r.id = s.repo_id
    LEFT JOIN visibility_policies vp ON vp.user_id = s.user_id
    WHERE s.repo_id IS NOT NULL ${scope}
    ORDER BY full_name
    LIMIT 200
  `);
  return rows.map((r) => r.full_name);
}

/**
 * Aggregate interval overlap without exposing session identities to callers. One
 * point per UTC day from `since` to `until` (exclusive), so a window that ends in the
 * past is not padded with empty days up to today.
 */
export function computeConcurrency(
  rows: SessionInterval[],
  since: Date,
  until = new Date(),
): ConcurrencyPoint[] {
  const endDay = new Date(until.getTime() - 1);
  endDay.setUTCHours(0, 0, 0, 0);
  const startDay = new Date(since);
  startDay.setUTCHours(0, 0, 0, 0);
  const output: ConcurrencyPoint[] = [];
  for (let day = new Date(startDay); day <= endDay; day.setUTCDate(day.getUTCDate() + 1)) {
    const dayStart = new Date(day);
    const dayEnd = new Date(day);
    dayEnd.setUTCDate(dayEnd.getUTCDate() + 1);
    const intervals = rows
      .map((row) => ({
        end: new Date(Math.min(row.endedAt.getTime(), dayEnd.getTime())),
        start: new Date(Math.max(row.startedAt.getTime(), dayStart.getTime())),
      }))
      .filter((row) => row.start < row.end);
    const events = intervals
      .flatMap((row) => [
        { at: row.start.getTime(), delta: 1 },
        { at: row.end.getTime(), delta: -1 },
      ])
      .sort((a, b) => a.at - b.at || a.delta - b.delta);
    let active = 0;
    let peakConcurrent = 0;
    for (const event of events) {
      active += event.delta;
      peakConcurrent = Math.max(peakConcurrent, active);
    }
    let parallelSessionCount = 0;
    for (let i = 0; i < intervals.length; i += 1) {
      const current = intervals[i];
      if (
        current &&
        intervals.some(
          (other, j) => i !== j && current.start < other.end && current.end > other.start,
        )
      ) {
        parallelSessionCount += 1;
      }
    }
    output.push({
      day: new Date(day),
      parallelSessionCount,
      parallelShare: intervals.length ? parallelSessionCount / intervals.length : 0,
      peakConcurrent,
      sessionCount: intervals.length,
    });
  }
  return output;
}

type IntervalRow = {
  ended_at: Date | null;
  last_event_at: Date;
  started_at: Date;
  user_id?: string;
};

/** Clips each session to the window, so a run that crosses an edge counts only inside it. */
function mapIntervals(rows: IntervalRow[], since: Date, until: Date): SessionInterval[] {
  return rows.map((row) => ({
    endedAt: new Date(Math.min((row.ended_at ?? row.last_event_at).getTime(), until.getTime())),
    startedAt: new Date(Math.max(row.started_at.getTime(), since.getTime())),
    ...(row.user_id !== undefined && { userId: row.user_id }),
  }));
}

async function getConcurrency(
  where: ReturnType<typeof Prisma.sql>,
  since: Date,
  options: TrendOptions = {},
): Promise<ConcurrencyPoint[]> {
  const until = options.until ?? new Date();
  // Overlap, not start time: a session already running at `since` is concurrent too.
  const rows = await getPrisma().$queryRaw<IntervalRow[]>(Prisma.sql`
    SELECT started_at, ended_at, last_event_at
    FROM interactive_sessions
    WHERE COALESCE(ended_at, last_event_at) > ${since} AND started_at < ${until} AND ${where} ${repoFilter('interactive_sessions', options.repo)}
  `);
  return computeConcurrency(mapIntervals(rows, since, until), since, until);
}

type RawRow = {
  day: Date;
  cost_usd: string | number;
  model: string | null;
  session_count: bigint;
};

function mapRows(rows: RawRow[]): ScopedTrendPoint[] {
  const byDay = new Map<string, ScopedTrendPoint>();
  for (const row of rows) {
    const day = new Date(row.day);
    const key = day.toISOString().slice(0, 10);
    let point = byDay.get(key);
    if (!point) {
      point = { costUsd: 0, day, models: [], sessionCount: 0 };
      byDay.set(key, point);
    }
    const costUsd = Number(row.cost_usd ?? 0);
    const sessionCount = Number(row.session_count ?? 0);
    point.costUsd += costUsd;
    point.sessionCount += sessionCount;
    const model = row.model ?? 'unknown';
    const existing = point.models.find((item) => item.model === model);
    if (existing) {
      existing.costUsd += costUsd;
      existing.sessionCount += sessionCount;
    } else {
      point.models.push({ costUsd, model, sessionCount });
    }
  }
  return [...byDay.values()].sort((a, b) => a.day.getTime() - b.day.getTime());
}

/** One row per day and model. A session counts on its primary model's row only. */
function dayModelRows(
  sessionWhere: Prisma.Sql,
  since: Date,
  options: TrendOptions,
): Promise<RawRow[]> {
  const where = Prisma.sql`${sessionWhere} AND s.started_at < ${options.until ?? new Date()}
    ${repoFilter('s', options.repo)}`;
  return getPrisma().$queryRaw<RawRow[]>(Prisma.sql`
    SELECT date_trunc('day', started_at) AS day, model, SUM(cost_usd) AS cost_usd,
           COUNT(*) FILTER (WHERE is_primary) AS session_count
    FROM ${modelUsageSql(where, since)} m
    GROUP BY 1, 2 ORDER BY day ASC, SUM(cost_usd) DESC
  `);
}

/** Daily spend, sessions, and model mix for one developer. */
export async function getUserTrends(
  userId: string,
  since: Date,
  options: TrendOptions = {},
): Promise<ScopedTrendPoint[]> {
  return mapRows(await dayModelRows(Prisma.sql`s.user_id = ${userId}::uuid`, since, options));
}

export async function getUserConcurrency(
  userId: string,
  since: Date,
  options: TrendOptions = {},
): Promise<ConcurrencyPoint[]> {
  return getConcurrency(Prisma.sql`user_id = ${userId}::uuid`, since, options);
}

/** Daily spend, sessions, and model mix for the already visibility-filtered team members. */
export async function getTeamTrends(
  visibleIds: string[],
  since: Date,
  options: TrendOptions = {},
): Promise<ScopedTrendPoint[]> {
  if (visibleIds.length === 0) {
    return [];
  }
  return mapRows(
    await dayModelRows(Prisma.sql`s.user_id = ANY(${visibleIds}::uuid[])`, since, options),
  );
}

export async function getTeamConcurrency(
  visibleIds: string[],
  since: Date,
  options: TrendOptions = {},
): Promise<ConcurrencyPoint[]> {
  if (visibleIds.length === 0) {
    return computeConcurrency([], since, options.until);
  }
  const ids = Prisma.join(visibleIds.map((id) => Prisma.sql`${id}::uuid`));
  return getConcurrency(Prisma.sql`user_id IN (${ids})`, since, options);
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

export const weeklyHourName = (dayOfWeek: number, hour: number) =>
  `${WEEKDAYS[dayOfWeek]} ${String(hour).padStart(2, '0')}:00`;

/** Stands for every model in a day that is not split by model. */
export const ALL_MODELS = 'All models';

/** Why a viewer gets no activity by hour. */
export const HOURS_WITHHELD =
  'Activity by hour is for org admins only: next to the days it would show what one person did.';
/** Why a viewer cannot filter the trends by repo. */
export const REPO_FILTER_WITHHELD =
  'The repo filter is for org admins only: next to the org totals it would show what one person did.';

/**
 * What a viewer of totals gets for a period: whole UTC days, whatever the start and end, and
 * every repo. Part of a day, or a day in one repo, is a number next to the whole day, and
 * the difference can be one person.
 */
function viewerWindow(since: Date, options: TrendOptions): { options: TrendOptions; since: Date } {
  const until = endOfUtcDay(options.until ?? new Date());
  return { options: { ...options, repo: undefined, until }, since: utcDay(since) };
}

/**
 * Daily org trend, applying the org metadata-sharing policy at the scan. A viewer of totals
 * gets the days of `sessionDayPlan`, not split by model: the models of all days next to the
 * total of each model give a hidden one away.
 */
export async function getOrgTrends(
  since: Date,
  canViewIndividuals: boolean,
  options: TrendOptions = {},
): Promise<Held<ScopedTrendPoint>> {
  const plan = await sessionDayPlan(canViewIndividuals);
  const window = canViewIndividuals ? { options, since } : viewerWindow(since, options);
  const days = mapRows(await dayModelRows(ORG_SESSIONS, window.since, window.options));
  return holdDays(days, plan, (point) =>
    canViewIndividuals
      ? point
      : {
          ...point,
          models: [{ costUsd: point.costUsd, model: ALL_MODELS, sessionCount: point.sessionCount }],
        },
  );
}

export async function getOrgConcurrency(
  from: Date,
  canViewIndividuals: boolean,
  asked: TrendOptions = {},
): Promise<Held<ConcurrencyPoint>> {
  const plan = await sessionDayPlan(canViewIndividuals);
  const { options, since } = canViewIndividuals
    ? { options: asked, since: from }
    : viewerWindow(from, asked);
  const until = options.until ?? new Date();
  const rows = await getPrisma().$queryRaw<IntervalRow[]>(Prisma.sql`
    SELECT s.started_at, s.ended_at, s.last_event_at, s.user_id::text AS user_id
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE COALESCE(s.ended_at, s.last_event_at) > ${since} AND s.started_at < ${until} AND COALESCE(vp.share_metadata_with_org, true) = true ${repoFilter('s', options.repo)}
  `);
  const intervals = mapIntervals(rows, since, until);
  // A session of the day before can still be open, so a day here can be about other people
  // than the sessions that started on it.
  const isSmallHere = ({ day }: ConcurrencyPoint) =>
    !canViewIndividuals &&
    isSmall(
      new Set(
        intervals
          .filter(
            (s) =>
              s.startedAt.getTime() < day.getTime() + 86_400_000 &&
              s.endedAt.getTime() > day.getTime(),
          )
          .map((s) => s.userId),
      ).size,
    );
  return holdDays(computeConcurrency(intervals, since, until), plan, (point) => point, isSmallHere);
}

export type ActivityHeatmapCell = {
  dayOfWeek: number;
  hour: number;
  costUsd: number;
  sessionCount: number;
};

type HeatmapRow = {
  day_of_week: number;
  hour: number;
  cost_usd: string | number;
  session_count: bigint;
};

function mapHeatmapRow(row: HeatmapRow): ActivityHeatmapCell {
  return {
    costUsd: Number(row.cost_usd ?? 0),
    dayOfWeek: Number(row.day_of_week),
    hour: Number(row.hour),
    sessionCount: Number(row.session_count ?? 0),
  };
}

export async function getUserActivityHeatmap(
  userId: string,
  since: Date,
  until = new Date(),
  timezone = 'UTC',
  repo?: string,
): Promise<ActivityHeatmapCell[]> {
  const rows = await getPrisma().$queryRaw<HeatmapRow[]>(Prisma.sql`
    SELECT EXTRACT(DOW FROM started_at AT TIME ZONE ${timezone})::int AS day_of_week,
           EXTRACT(HOUR FROM started_at AT TIME ZONE ${timezone})::int AS hour,
           COALESCE(SUM(total_cost_usd), 0) AS cost_usd, COUNT(*) AS session_count
    FROM interactive_sessions
    WHERE user_id = ${userId}::uuid AND started_at >= ${since} AND started_at < ${until} ${repoFilter('interactive_sessions', repo)}
    GROUP BY 1, 2 ORDER BY 1, 2
  `);
  return rows.map(mapHeatmapRow);
}

export async function getTeamActivityHeatmap(
  visibleIds: string[],
  since: Date,
  until = new Date(),
  timezone = 'UTC',
  repo?: string,
): Promise<ActivityHeatmapCell[]> {
  if (visibleIds.length === 0) {
    return [];
  }
  const ids = Prisma.join(visibleIds.map((id) => Prisma.sql`${id}::uuid`));
  const rows = await getPrisma().$queryRaw<HeatmapRow[]>(Prisma.sql`
    SELECT EXTRACT(DOW FROM started_at AT TIME ZONE ${timezone})::int AS day_of_week,
           EXTRACT(HOUR FROM started_at AT TIME ZONE ${timezone})::int AS hour,
           COALESCE(SUM(total_cost_usd), 0) AS cost_usd, COUNT(*) AS session_count
    FROM interactive_sessions
    WHERE user_id IN (${ids}) AND started_at >= ${since} AND started_at < ${until} ${repoFilter('interactive_sessions', repo)}
    GROUP BY 1, 2 ORDER BY 1, 2
  `);
  return rows.map(mapHeatmapRow);
}

/**
 * Null for a viewer of totals. An hour is nearly always one or two people, and an hour that is
 * not still gives the others away next to the days, which are shown for any period.
 */
export async function getOrgActivityHeatmap(
  since: Date,
  canViewIndividuals: boolean,
  until = new Date(),
  timezone = 'UTC',
  repo?: string,
): Promise<ActivityHeatmapCell[] | null> {
  if (!canViewIndividuals) {
    return null;
  }
  const rows = await getPrisma().$queryRaw<HeatmapRow[]>(Prisma.sql`
    SELECT EXTRACT(DOW FROM s.started_at AT TIME ZONE ${timezone})::int AS day_of_week,
           EXTRACT(HOUR FROM s.started_at AT TIME ZONE ${timezone})::int AS hour,
           COALESCE(SUM(s.total_cost_usd), 0) AS cost_usd, COUNT(*) AS session_count
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id AND u.deactivated_at IS NULL
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE s.started_at >= ${since} AND s.started_at < ${until}
      AND COALESCE(vp.share_metadata_with_org, true) = true ${repoFilter('s', repo)}
    GROUP BY 1, 2 ORDER BY 1, 2
  `);
  return rows.map(mapHeatmapRow);
}
