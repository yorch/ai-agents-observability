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

/** The items of each group, in order. An item whose group is null is in none. */
export function groupItems<T>(items: T[], groupOf: (item: T) => string | null): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const group = groupOf(item);
    if (group === null) {
      continue;
    }
    const list = groups.get(group);
    if (list) {
      list.push(item);
    } else {
      groups.set(group, [item]);
    }
  }
  return groups;
}

/**
 * `holdBack` for numbers that are shown in several groupings at once: one list of items
 * (tickets) and tables that each add the same items up differently (project, epic, type).
 *
 * An item can then be worked out from more than its own list: an epic minus the tickets of
 * it that are shown, or a project minus the epics inside it. So for every group on show,
 * and for everything together, what is left after taking away the shown items and the
 * groups of any one table inside it is about nobody or about `MIN_GROUP_USERS` developers.
 * Where it is not, more is hidden, smallest first. Combining three tables is not covered.
 *
 * `groupOf` names the group an item is in, one function per table; null for none.
 */
export function hideNested<T extends { user_ids: string[] }>(
  items: T[],
  tables: ((item: T) => string | null)[],
  itemIsSmall: (item: T) => boolean = () => false,
): { groups: Set<string>[]; items: Set<T> } {
  const peopleIn = (list: Iterable<T>) => new Set([...list].flatMap((i) => i.user_ids)).size;
  const isSmall = (people: number) => people > 0 && people < MIN_GROUP_USERS;
  const members = tables.map((groupOf) => groupItems(items, groupOf));
  const hiddenItems = new Set(items.filter((i) => isSmall(i.user_ids.length) || itemIsSmall(i)));
  const hiddenGroups = members.map(
    (groups) => new Set([...groups].filter(([, list]) => isSmall(peopleIn(list))).map(([g]) => g)),
  );

  /** Hides one more thing inside `parent` if its remainder is about too few. */
  const hideOne = (parent: T[], table: number): boolean => {
    // One past the last table: only the items on show are taken away.
    const groupOf = tables[table] ?? (() => null);
    const inside = groupItems(parent, groupOf);
    for (const [group, list] of inside) {
      const partly = list.length < (members[table]?.get(group)?.length ?? 0);
      const itself = list.length === parent.length;
      if (partly || itself || hiddenGroups[table]?.has(group)) {
        inside.delete(group);
      }
    }
    const rest = parent.filter((item) => {
      const group = groupOf(item);
      return group === null || !inside.has(group);
    });
    if (!isSmall(peopleIn(rest.filter((i) => hiddenItems.has(i))))) {
      return false;
    }
    const nextItem = rest
      .filter((i) => !hiddenItems.has(i) && i.user_ids.length > 0)
      .sort((a, b) => a.user_ids.length - b.user_ids.length)[0];
    if (nextItem) {
      hiddenItems.add(nextItem);
      return true;
    }
    const nextGroup = [...inside]
      .filter(([, list]) => peopleIn(list) > 0)
      .sort((a, b) => peopleIn(a[1]) - peopleIn(b[1]))[0];
    if (nextGroup) {
      hiddenGroups[table]?.add(nextGroup[0]);
      return true;
    }
    return false;
  };

  // Hiding more can leave another group with too small a remainder, so go on until a
  // whole round changes nothing. It ends: every round hides something.
  for (let changed = true; changed; ) {
    changed = false;
    const shown = members.flatMap((groups, i) =>
      [...groups].filter(([g]) => !hiddenGroups[i]?.has(g)).map(([, list]) => list),
    );
    for (const parent of [items, ...shown]) {
      for (let table = 0; table <= tables.length; table++) {
        while (hideOne(parent, table)) {
          changed = true;
        }
      }
    }
  }
  return { groups: hiddenGroups, items: hiddenItems };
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
