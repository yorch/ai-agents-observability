/**
 * The smallest group of developers a number may be about, for a reader who may see org
 * totals but not single people. Below it a team, repo or day is really one person's row,
 * and anyone who knows the team can tell whose. This is the one place that says so.
 */
export const MIN_GROUP_USERS = 3;

export type HiddenGroups = { count: number; names: string[] };

/** Rows, plus what was left out of them. `hidden` is absent when nothing was. */
export type Held<T> = T[] & { hidden?: HiddenGroups };

type Row = { user_ids?: string[] | null };

type HoldOptions<R> = {
  /** Applied after hiding, so a hidden row does not silently use up a place. */
  limit?: number;
  /** What to call a hidden row. Leave out for rows without a name (days). */
  name?: (row: R) => string;
};

/**
 * Drops the rows that are about fewer than `MIN_GROUP_USERS` developers, unless the reader
 * may see individuals. `user_ids` is the distinct developers behind a row.
 *
 * Pages show the total next to its parts, so one hidden row is the total minus the rest.
 * While the hidden rows together are still about too few developers, the smallest visible
 * row is hidden as well.
 */
export function holdBack<R extends Row, T>(
  rows: R[],
  canViewIndividuals: boolean,
  map: (row: R) => T,
  opts: HoldOptions<R> = {},
): Held<T> {
  if (canViewIndividuals) {
    return rows.slice(0, opts.limit).map(map);
  }
  // A row about nobody (a team without activity) gives nothing away.
  const sizeOf = (r: R) => new Set(r.user_ids ?? []).size;
  const hidden = new Set(rows.filter((r) => sizeOf(r) > 0 && sizeOf(r) < MIN_GROUP_USERS));
  if (hidden.size > 0) {
    const people = new Set([...hidden].flatMap((r) => r.user_ids ?? []));
    const bySize = rows
      .filter((r) => !hidden.has(r) && sizeOf(r) > 0)
      .sort((a, b) => sizeOf(a) - sizeOf(b));
    for (const row of bySize) {
      if (people.size >= MIN_GROUP_USERS) {
        break;
      }
      hidden.add(row);
      for (const id of row.user_ids ?? []) {
        people.add(id);
      }
    }
  }
  const out: Held<T> = rows
    .filter((r) => !hidden.has(r))
    .slice(0, opts.limit)
    .map(map);
  if (hidden.size > 0) {
    const { name } = opts;
    out.hidden = {
      count: hidden.size,
      names: name ? rows.filter((r) => hidden.has(r)).map(name) : [],
    };
  }
  return out;
}

/** The same rule for one number. Nobody at all is a real zero, and shown. */
export function groupIsShown(userCount: number, canViewIndividuals: boolean): boolean {
  return canViewIndividuals || userCount === 0 || userCount >= MIN_GROUP_USERS;
}

/** In place of a whole view whose totals are about too few developers. */
export const VIEW_HIDDEN = `Hidden to protect individuals: fewer than ${MIN_GROUP_USERS} developers were active in this period. Choose a longer period.`;

/** Said wherever a PR cost or an average of it is shown: it is the PR's full cost. */
export const PR_COST_NOTE =
  'A PR cost includes every linked session, also from people in other teams or who do not share their sessions.';

/** One line for pages, exports and MCP. Null when nothing was hidden. */
export function hiddenNote(hidden: HiddenGroups | undefined, noun = 'row'): string | null {
  if (!hidden || hidden.count === 0) {
    return null;
  }
  const what =
    hidden.names.length > 0 && hidden.names.length <= 5
      ? hidden.names.join(', ')
      : `${hidden.count} ${noun}${hidden.count === 1 ? '' : 's'}`;
  return `Hidden to protect individuals (fewer than ${MIN_GROUP_USERS} developers): ${what}.`;
}
