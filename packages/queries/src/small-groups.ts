/**
 * The smallest group of developers a number may be about, for a reader who may see org
 * totals but not single people. Below it a team, repo or day is really one person's row,
 * and anyone who knows the team can tell whose. This is the one place that says so.
 */
export const MIN_GROUP_USERS = 3;

/**
 * `others` are those of them that are about enough developers themselves, and are hidden only
 * so that a small one next to them cannot be worked out. They need another reason than the
 * small ones: "fewer than 3 developers" is not true of them.
 */
export type HiddenGroups = {
  count: number;
  names: string[];
  others?: { count: number; names: string[] };
};

declare const ROWS: unique symbol;

/**
 * Rows, plus what was left out of them. `hidden` is absent when nothing was.
 *
 * At run time this is an array with a `hidden` property. The type does not say so: an array
 * invites `rows.length === 0` ("none in this period") and `rows.reduce(...)` ("in total"),
 * and both are false once a row was left out. So a caller cannot treat it as an array, and
 * has to pick one of the ways that know about the hidden rows: `HeldRows` and `HeldStat` in
 * web, `heldTotal`, or `shownRows`, which says in its name what the list is.
 */
export type Held<T> = { hidden?: HiddenGroups; readonly [ROWS]: T };

/** The rows that may be shown. Not "all rows", so never the base of a total or of "none". */
export function shownRows<T>(rows: Held<T>): T[] {
  return [...(rows as unknown as T[])];
}

/** Rows this reader may see, marked with what was left out of them. */
export function held<T>(rows: T[], hidden?: HiddenGroups): Held<T> {
  return (hidden ? Object.assign(rows, { hidden }) : rows) as unknown as Held<T>;
}

type Row = { user_ids?: string[] | null };

type HoldOptions<R> = {
  /** Rows to hide whatever their size, because another table would give them away. */
  alsoHide?: (row: R) => boolean;
  /**
   * Rows that are part of the total but never listed: sessions without a repo, people
   * without a team. The query has to return them, or the reader works them out as the total
   * minus the list.
   */
  isRest?: (row: R) => boolean;
  /** Applied after hiding, so a hidden row does not silently use up a place. */
  limit?: number;
  /** What to call a hidden row. Leave out for rows without a name (weeks). */
  name?: (row: R) => string;
  /**
   * What a row is worth to the reader (its calls, its cost). When another row has to go to
   * protect a small one, the one worth least goes, so the top of the table stays. Leave out
   * where several pages must hide the same rows and rank them differently (teams).
   */
  worth?: (row: R) => number;
  /**
   * The rows are groups of people (teams), and a row adds up everything its people did.
   * Someone in two teams then counts twice, so the teams minus the total is that person.
   */
  wholePeople?: boolean;
};

/** Everybody behind these rows. */
export function peopleIn(rows: Iterable<{ user_ids?: string[] | null }>): Set<string> {
  return new Set([...rows].flatMap((r) => r.user_ids ?? []));
}

/** Not enough people to show. Nobody at all gives nothing away. */
export function isSmall(people: number): boolean {
  return people > 0 && people < MIN_GROUP_USERS;
}

/** What was left out, for `held`. Undefined when nothing was. */
export function hiddenGroups<R>(
  rows: R[],
  isOther: (row: R) => boolean,
  name?: (row: R) => string,
): HiddenGroups | undefined {
  const describe = (list: R[]) => ({ count: list.length, names: name ? list.map(name) : [] });
  const others = rows.filter(isOther);
  return rows.length === 0
    ? undefined
    : { ...describe(rows), ...(others.length > 0 && { others: describe(others) }) };
}

/**
 * Drops the rows that are about fewer than `MIN_GROUP_USERS` developers, unless the reader
 * may see individuals. `user_ids` is the distinct developers behind a row.
 *
 * Pages show the total next to its parts, so one hidden row is the total minus the rest.
 * While what is left over is still about too few developers, one more row is hidden: the one
 * worth least (`worth`), or else the one with the fewest developers. Equal ones go by name, so
 * that two pages over the same people hide the same rows.
 */
export function holdBack<R extends Row, T>(
  rows: R[],
  canViewIndividuals: boolean,
  map: (row: R) => T,
  opts: HoldOptions<R> = {},
): Held<T> {
  const { alsoHide = () => false, isRest = () => false, limit, name } = opts;
  const worth = opts.worth ?? ((r: R) => peopleIn([r]).size);
  const listed = rows.filter((r) => !isRest(r));
  if (canViewIndividuals) {
    return held(listed.slice(0, limit).map(map));
  }
  const sizeOf = (r: R) => peopleIn([r]).size;
  const hidden = new Set(listed.filter((r) => isSmall(sizeOf(r)) || alsoHide(r)));
  const leftOver = () => {
    if (!opts.wholePeople) {
      return peopleIn(rows.filter((r) => isRest(r) || hidden.has(r))).size;
    }
    const rowsWith = new Map<string, number>();
    for (const row of listed.filter((r) => !hidden.has(r))) {
      for (const person of peopleIn([row])) {
        rowsWith.set(person, (rowsWith.get(person) ?? 0) + 1);
      }
    }
    return [...peopleIn(rows)].filter((person) => rowsWith.get(person) !== 1).length;
  };
  const leastFirst = listed
    .filter((r) => !hidden.has(r) && sizeOf(r) > 0)
    .sort((a, b) => worth(a) - worth(b) || (name?.(a) ?? '').localeCompare(name?.(b) ?? ''));
  while (isSmall(leftOver())) {
    const next = leastFirst.shift();
    if (!next) {
      break;
    }
    hidden.add(next);
  }
  return held(
    listed
      .filter((r) => !hidden.has(r))
      .slice(0, limit)
      .map(map),
    hiddenGroups(
      listed.filter((r) => hidden.has(r)),
      (r) => !isSmall(sizeOf(r)),
      name,
    ),
  );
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
 * Where it is not, more is hidden: what is worth least (`worth` of an item, summed for a
 * group), or else what has the fewest developers. Combining three tables is not covered.
 *
 * `groupOf` names the group an item is in, one function per table; null for none.
 */
export function hideNested<T extends { user_ids: string[] }>(
  items: T[],
  tables: ((item: T) => string | null)[],
  itemIsSmall: (item: T) => boolean = () => false,
  worth?: (item: T) => number,
): { groups: Set<string>[]; items: Set<T> } {
  const sizeOf = (list: Iterable<T>) => peopleIn(list).size;
  const worthOf = (list: T[]) =>
    worth ? list.reduce((sum, i) => sum + worth(i), 0) : sizeOf(list);
  const members = tables.map((groupOf) => groupItems(items, groupOf));
  const hiddenItems = new Set(items.filter((i) => isSmall(i.user_ids.length) || itemIsSmall(i)));
  const hiddenGroups = members.map(
    (groups) => new Set([...groups].filter(([, list]) => isSmall(sizeOf(list))).map(([g]) => g)),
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
    if (!isSmall(sizeOf(rest.filter((i) => hiddenItems.has(i))))) {
      return false;
    }
    const nextItem = rest
      .filter((i) => !hiddenItems.has(i) && i.user_ids.length > 0)
      .sort((a, b) => worthOf([a]) - worthOf([b]))[0];
    if (nextItem) {
      hiddenItems.add(nextItem);
      return true;
    }
    const nextGroup = [...inside]
      .filter(([, list]) => sizeOf(list) > 0)
      .sort((a, b) => worthOf(a[1]) - worthOf(b[1]))[0];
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

/**
 * What the rows add up to. `partial`: rows were left out, so it is not the total and has to
 * be labelled; null when every row was.
 */
export function heldTotal<T>(
  rows: Held<T>,
  pick: (row: T) => number,
): { partial: boolean; value: number | null } {
  const shown = shownRows(rows);
  return {
    partial: rows.hidden !== undefined,
    value: rows.hidden && shown.length === 0 ? null : shown.reduce((n, r) => n + pick(r), 0),
  };
}

/** In place of a whole view whose totals are about too few developers. */
export const VIEW_HIDDEN = `Hidden to protect individuals: fewer than ${MIN_GROUP_USERS} developers were active in this period. Choose a longer period.`;

/** In place of a number that a longer period may not bring back. `who` finishes the sentence. */
export const hiddenBecause = (who: string) =>
  `Hidden to protect individuals: fewer than ${MIN_GROUP_USERS} developers ${who}.`;

/** Said wherever a PR cost or an average of it is shown: it is the PR's full cost. */
export const PR_COST_NOTE =
  'A PR cost includes every linked session, also from people in other teams or who do not share their sessions.';

/** "days", "classes", "categories": the nouns the notes are about. */
export function pluralOf(noun: string): string {
  if (/[^aeiou]y$/.test(noun)) {
    return `${noun.slice(0, -1)}ies`;
  }
  return /s$/.test(noun) ? `${noun}es` : `${noun}s`;
}

/** One line for pages, exports and MCP, with the true reason. Null when nothing was hidden. */
export function hiddenNote(hidden: HiddenGroups | undefined, noun = 'row'): string | null {
  if (!hidden || hidden.count === 0) {
    return null;
  }
  const list = (count: number, names: string[]) =>
    names.length > 0 && names.length <= 5
      ? names.join(', ')
      : `${count} ${count === 1 ? noun : pluralOf(noun)}`;
  const { others } = hidden;
  const small = hidden.count - (others?.count ?? 0);
  const otherNames = [...(others?.names ?? [])];
  // One name can stand for two rows, so each is taken off once.
  const smallNames = hidden.names.filter((n) => {
    const i = otherNames.indexOf(n);
    if (i >= 0) {
      otherNames.splice(i, 1);
    }
    return i < 0;
  });
  const tooFew = `fewer than ${MIN_GROUP_USERS} developers`;
  if (small === 0 && others) {
    return `Hidden so that figures about ${tooFew} cannot be worked out: ${list(others.count, others.names)}.`;
  }
  const first = `Hidden to protect individuals (${tooFew}): ${list(small, smallNames)}.`;
  return others
    ? `${first} Also hidden, so that ${small === 1 ? 'this' : 'these'} cannot be worked out: ${list(others.count, others.names)}.`
    : first;
}
