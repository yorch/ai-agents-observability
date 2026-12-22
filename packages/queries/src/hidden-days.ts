import { Prisma } from '@ai-agents-observability/db';
import { getPrisma } from './db';
import { ORG_SESSIONS } from './model-usage';
import { type Held, held, hiddenGroups, isSmall } from './small-groups';

/**
 * Which days an org viewer does not get, decided once for every page, export and MCP tool.
 *
 * The answer never depends on the period or the filter that was asked for. If it did, a day
 * hidden in one period and shown in another would give the day it protects away: the total of
 * the first period minus its shown days, minus this one. So the plan is made over all days,
 * and a query takes from it the days it lists.
 *
 * The rule, over whole UTC days:
 *
 * 1. A day about fewer than `MIN_GROUP_USERS` developers is hidden.
 * 2. So are the days after it, until the hidden ones together are about enough developers.
 * 3. The totals of trailing periods and of months stand next to the days, so each of them
 *    minus its shown days has to be about enough developers too. Where it is not, the shown
 *    day nearest to a hidden one goes as well. A day that such a period cuts in two is shown
 *    only when each part is about enough developers.
 *
 * Why that is enough: every number is then a sum of the same pieces, the shown days and what
 * each stretch between two period starts has left. No two pieces overlap, and each is about
 * nobody or about enough developers, so no sum or difference of the numbers is about fewer.
 *
 * What it does not cover: a stretch that is about one or two developers in all (the last 30
 * days minus the last 7), and the same page saved at two moments. See docs/reporting.md.
 */
export type DaySlice = {
  day: Date;
  /** Which stretch between two period starts it is in, counted from 1. 0: before all. */
  part: number;
  user_ids: string[];
};

export type DayPlan = {
  isHidden: (day: Date) => boolean;
  /** Hidden though it is about enough developers itself. */
  isOther: (day: Date) => boolean;
};

const DAY_MS = 86_400_000;

export const utcDay = (at: Date) => new Date(Math.floor(at.getTime() / DAY_MS) * DAY_MS);
export const nextUtcDay = (at: Date) => new Date(utcDay(at).getTime() + DAY_MS);
/** The end of the last whole day of a period: `until` itself when it is at midnight. */
export const endOfUtcDay = (until: Date) => nextUtcDay(new Date(until.getTime() - 1));

/** What a day is called when it is hidden. The charts look a missing day up under it. */
export const trendDayName = (day: Date) => day.toISOString().slice(0, 10);

/** The starts of the periods whose totals a viewer gets next to the days, oldest first. */
export function periodStarts(now: Date): Date[] {
  // A period of 7, 30 or 90 days, and the one before it that it is compared with.
  const trailing = [7, 14, 30, 60, 90, 180].map((days) => new Date(now.getTime() - days * DAY_MS));
  // The cost forecast: this month, and how the six before it came out.
  const months = Array.from(
    { length: 7 },
    (_, i) => new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - i, 1)),
  );
  return [...trailing, ...months].sort((a, b) => a.getTime() - b.getTime());
}

/** The rule above. Pure, so that a test can play the reader against it. */
export function planDays(slices: DaySlice[]): DayPlan {
  type Day = { parts: Map<number, Set<string>>; people: Set<string> };
  const days = new Map<number, Day>();
  for (const { day, part, user_ids } of slices) {
    const at = day.getTime();
    const entry = days.get(at) ?? { parts: new Map(), people: new Set<string>() };
    days.set(at, entry);
    const people = entry.parts.get(part) ?? new Set<string>();
    entry.parts.set(part, people);
    for (const user of user_ids) {
      people.add(user);
      entry.people.add(user);
    }
  }
  const order = [...days.keys()].sort((a, b) => a - b);
  const of = (at: number) => days.get(at) as Day;
  const hidden = new Set<number>();

  let group: Set<string> | null = null;
  for (const at of order) {
    const { people } = of(at);
    if (group || isSmall(people.size)) {
      hidden.add(at);
      group = new Set([...(group ?? []), ...people]);
      if (!isSmall(group.size)) {
        group = null;
      }
    }
  }

  const cutTooSmall = (at: number) => [...of(at).parts.values()].some((p) => isSmall(p.size));
  for (const at of order.filter((d) => !hidden.has(d) && cutTooSmall(d))) {
    hidden.add(at);
  }
  // Hiding a day adds to what is left of every stretch it is in, so go on until none is small.
  const stretches = [...new Set(slices.map((s) => s.part))].filter((part) => part > 0);
  for (let changed = true; changed; ) {
    changed = false;
    for (const part of stretches) {
      const inPart = order.filter((at) => of(at).parts.has(part));
      const gone = inPart.filter((at) => hidden.has(at));
      const left = new Set(gone.flatMap((at) => [...(of(at).parts.get(part) ?? [])]));
      if (!isSmall(left.size)) {
        continue;
      }
      const distance = (at: number) => Math.min(...gone.map((g) => Math.abs(g - at)));
      const [nearest] = inPart
        .filter((at) => !hidden.has(at))
        .sort((a, b) => distance(a) - distance(b) || a - b);
      if (nearest !== undefined) {
        hidden.add(nearest);
        changed = true;
      }
    }
  }
  return {
    isHidden: (day) => hidden.has(day.getTime()),
    isOther: (day) => hidden.has(day.getTime()) && !isSmall(of(day.getTime()).people.size),
  };
}

const EVERY_DAY: DayPlan = { isHidden: () => false, isOther: () => false };

/** The stretch a moment is in, for `DaySlice.part`. */
export const partSql = (ts: Prisma.Sql, now = new Date()) =>
  Prisma.sql`width_bucket(${ts}, ${periodStarts(now)}::timestamptz[])`;

/** The plan for everything that adds up sessions by the day they started. */
export async function sessionDayPlan(canViewIndividuals: boolean): Promise<DayPlan> {
  if (canViewIndividuals) {
    return EVERY_DAY;
  }
  // All days ever, or a day's answer would depend on where the period starts.
  const slices = await getPrisma().$queryRaw<DaySlice[]>(Prisma.sql`
    SELECT date_trunc('day', s.started_at)     AS day,
           ${partSql(Prisma.sql`s.started_at`)} AS part,
           ARRAY_AGG(DISTINCT s.user_id::text) AS user_ids
    FROM interactive_sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN visibility_policies vp ON vp.user_id = u.id
    WHERE ${ORG_SESSIONS}
    GROUP BY 1, 2
  `);
  return planDays(slices);
}

/** As far back as a page about calls goes, at midnight. */
export const callsSince = () => utcDay(new Date(Date.now() - 90 * DAY_MS));

/**
 * The same for calls. `calls(start)` selects them from `start`, which is always `callsSince()`
 * and so are the people in it: neither may come from the period that was asked for.
 */
export async function callDayPlan(
  calls: (start: Date) => Prisma.Sql,
  canViewIndividuals: boolean,
): Promise<DayPlan> {
  if (canViewIndividuals) {
    return EVERY_DAY;
  }
  const slices = await getPrisma().$queryRaw<DaySlice[]>(Prisma.sql`
    SELECT date_trunc('day', ts)             AS day,
           ${partSql(Prisma.sql`ts`)}        AS part,
           ARRAY_AGG(DISTINCT user_id::text) AS user_ids
    FROM ${calls(callsSince())} c
    GROUP BY 1, 2
  `);
  return planDays(slices);
}

/** The days a plan lets through. `isSmallHere`: about too few people in this table alone. */
export function holdDays<R extends { day: Date }, T>(
  rows: R[],
  plan: DayPlan,
  map: (row: R) => T,
  isSmallHere: (row: R) => boolean = () => false,
): Held<T> {
  const isGone = (r: R) => plan.isHidden(r.day) || isSmallHere(r);
  return held(
    rows.filter((r) => !isGone(r)).map(map),
    hiddenGroups(
      rows.filter(isGone),
      (r) => plan.isOther(r.day) && !isSmallHere(r),
      (r) => trendDayName(r.day),
    ),
  );
}
