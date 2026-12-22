import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrgCohortFriction } from './cohort-queries';
import { configureQueries } from './db';
import { getTeamEffectivenessDistribution } from './effectiveness-queries';
import { getKnowledgeTopics } from './knowledge-queries';
import { getOrgEffectiveness } from './org-queries';
import { getPromptIntents } from './prompt-queries';
import {
  groupIsShown,
  groupItems,
  held,
  heldTotal,
  hiddenNote,
  hideNested,
  holdBack,
  MIN_GROUP_USERS,
  shownRows,
} from './small-groups';

const mockPrisma = vi.hoisted(() => ({ $queryRaw: vi.fn() }));

vi.mock('@ai-agents-observability/db', async (orig) => ({
  ...(await orig<typeof import('@ai-agents-observability/db')>()),
  createClient: vi.fn(() => mockPrisma),
  withInteractiveOnly: <T>(c: T): T => c,
}));

const SINCE = new Date('2026-01-01T00:00:00Z');

beforeEach(() => {
  configureQueries({ databaseUrl: 'postgresql://test:test@x:5432/x' });
  mockPrisma.$queryRaw.mockReset();
});

describe('holdBack', () => {
  const row = (name: string, ...user_ids: string[]) => ({ name, user_ids });
  const names = (rows: ReturnType<typeof row>[], canView = false) =>
    holdBack(rows, canView, (r) => r.name, { name: (r) => r.name });

  it('hides a small group and the next smallest, so the total does not give it away', () => {
    const out = names([
      row('big', 'a', 'b', 'c', 'd', 'e'),
      row('mid', 'a', 'b', 'f'),
      row('solo', 'z'),
    ]);
    expect(shownRows(out)).toEqual(['big']);
    expect(out.hidden).toEqual({
      count: 2,
      names: ['mid', 'solo'],
      others: { count: 1, names: ['mid'] },
    });
    // `mid` has three developers, so the note may not say that it has fewer.
    expect(hiddenNote(out.hidden)).toBe(
      'Hidden to protect individuals (fewer than 3 developers): solo. Also hidden, so that this cannot be worked out: mid.',
    );
  });

  it('hides no more once the hidden rows are together about 3 developers', () => {
    const out = names([row('big', 'a', 'b', 'c'), row('x', 'x'), row('y', 'y'), row('z', 'z')]);
    expect(shownRows(out)).toEqual(['big']);
  });

  it('keeps a row about nobody, and everything for a reader who may see individuals', () => {
    expect(shownRows(names([row('empty'), row('big', 'a', 'b', 'c')]))).toEqual(['empty', 'big']);
    expect(shownRows(names([row('solo', 'z')], true))).toEqual(['solo']);
  });

  it('gives up the row worth least, not the top one', () => {
    const rows = [row('Bash', 'a', 'b', 'c'), row('Glob', 'a', 'b', 'c', 'd'), row('own', 'z')];
    const worth = (r: { name: string }) => (r.name === 'Bash' ? 900 : 4);
    const out = holdBack(rows, false, (r) => r.name, { name: (r) => r.name, worth });
    expect(shownRows(out)).toEqual(['Bash']);
  });

  it('counts rows it does not name by their reason', () => {
    const names = ['1', '2', '3', '4', '5', '6', '7', '7'];
    const note = hiddenNote({ count: 8, names, others: { count: 1, names: ['7'] } }, 'tool');
    expect(note).toContain('(fewer than 3 developers): 7 tools. Also hidden');
    expect(note).toContain('so that these cannot be worked out: 7.');
  });

  it('counts the unnamed remainder, and never lists it', () => {
    const rows = [
      row('big', 'a', 'b', 'c', 'd'),
      row('mid', 'a', 'b', 'c'),
      { name: '', user_ids: ['z'] },
    ];
    const opts = {
      isRest: (r: { name: string }) => r.name === '',
      name: (r: { name: string }) => r.name,
    };
    const viewer = holdBack(rows, false, (r) => r.name, opts);
    expect(shownRows(viewer)).toEqual(['big']);
    expect(viewer.hidden).toEqual({
      count: 1,
      names: ['mid'],
      others: { count: 1, names: ['mid'] },
    });
    expect(hiddenNote(viewer.hidden)).toBe(
      'Hidden so that figures about fewer than 3 developers cannot be worked out: mid.',
    );
    expect(shownRows(holdBack(rows, true, (r) => r.name, opts))).toEqual(['big', 'mid']);
  });

  it('teams: somebody in two of them is the sum minus the total', () => {
    const rows = [row('t1', 'a', 'b', 'c', 'm'), row('t2', 'd', 'e', 'f', 'm')];
    const viewer = holdBack(rows, false, (r) => r.name, { name: (r) => r.name, wholePeople: true });
    expect(shownRows(viewer)).toEqual(['t2']);
    expect(shownRows(names(rows))).toEqual(['t1', 't2']);
  });

  it('hides the same row whatever the order, so two pages do not differ', () => {
    const rows = [row('b', 'a', 'b', 'c'), row('a', 'd', 'e', 'f'), row('solo', 'z')];
    expect(shownRows(names(rows))).toEqual(['b']);
    expect(shownRows(names([...rows].reverse()))).toEqual(['b']);
  });

  it('a sum over partly hidden rows says so, and is unknown when all are hidden', () => {
    const hidden = { count: 1, names: [] };
    expect(heldTotal(held([1, 2]), (n) => n)).toEqual({ partial: false, value: 3 });
    expect(heldTotal(held([1, 2], hidden), (n) => n)).toEqual({ partial: true, value: 3 });
    expect(heldTotal(held<number>([], hidden), (n) => n)).toEqual({ partial: true, value: null });
    expect(heldTotal(held<number>([]), (n) => n)).toEqual({ partial: false, value: 0 });
  });

  it('applies the same threshold to one number', () => {
    expect([0, 1, 2, 3].map((n) => groupIsShown(n, false))).toEqual([true, false, false, true]);
  });
});

describe('aggregates hold back groups small enough to describe one person', () => {
  it('cohort friction: needs 3 developers and 5 scored sessions', async () => {
    const cohort = (month: string, users: number, scored: number, median: number | null = 0.4) => ({
      cohort_month: month,
      median_friction: median,
      scored_sessions: BigInt(scored),
      user_count: BigInt(users),
    });
    mockPrisma.$queryRaw.mockResolvedValue([
      cohort('2026-01', 2, 50),
      cohort('2026-02', 9, 4),
      cohort('2026-03', 9, 9, null),
      cohort('2026-04', 3, 5),
    ]);
    expect(await getOrgCohortFriction(SINCE)).toEqual([
      { cohortMonth: '2026-04', medianFriction: 0.4, scoredSessions: 5, userCount: 3 },
    ]);
  });

  // Row 0: one developer. Row 1: two sessions. Row 2: exactly at both thresholds.
  const clusters = {
    sessions_0: 40n,
    sessions_1: 2n,
    sessions_2: 3n,
    total_sessions: 45n,
    users_0: 1n,
    users_1: 2n,
    users_2: 3n,
  };

  it('knowledge topics: needs 3 sessions and 3 developers, and counts what it held back', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([clusters]);
    const r = await getKnowledgeTopics(SINCE);
    expect(r.topics.map((t) => [t.sessionCount, t.userCount])).toEqual([[3, 3]]);
    expect(r).toMatchObject({ suppressed: 2, totalSessions: 45 });
  });

  it('prompt intents: the same thresholds, so no cost or friction of one developer', async () => {
    mockPrisma.$queryRaw.mockResolvedValue([{ ...clusters, cost_0: 99, friction_0: 0.9 }]);
    const r = await getPromptIntents(SINCE);
    expect(r.intents.map((t) => [t.sessionCount, t.userCount])).toEqual([[3, 3]]);
    expect(r).toMatchObject({ suppressed: 2, totalSessions: 45 });
  });

  it.each([
    ['org', () => getOrgEffectiveness(SINCE, false)],
    ['team', () => getTeamEffectivenessDistribution(['u1'], { since: SINCE })],
  ])('%s friction percentiles: null below 5 scored sessions', async (_n, load) => {
    const pct = (count: bigint) => [{ count, p25: 0.1, p50: 0.2, p75: 0.3, users: 3n }];
    mockPrisma.$queryRaw.mockResolvedValueOnce(pct(4n)).mockResolvedValueOnce([]);
    expect(await load()).toMatchObject({ friction: null, scoredSessions: 4 });
    mockPrisma.$queryRaw.mockResolvedValueOnce(pct(5n)).mockResolvedValueOnce([]);
    expect(await load()).toMatchObject({ friction: { p25: 0.1, p50: 0.2, p75: 0.3 } });
  });
});

describe('hideNested', () => {
  type Item = { epic: string | null; key: string; project: string; user_ids: string[] };
  const item = (key: string, users: string, project: string, epic: string | null = null) =>
    ({ epic, key, project, user_ids: [...users] }) satisfies Item;
  const tables = [(i: Item) => i.project, (i: Item) => i.epic];
  const keys = (set: Set<Item>) => [...set].map((i) => i.key).sort();

  it('hides a second ticket, so the epic does not give away the first', () => {
    const items = [
      item('A-1', 'abc', 'A', 'E'),
      item('A-2', 'x', 'A', 'E'),
      item('A-3', 'abcd', 'A', 'E'),
    ];
    const hidden = hideNested(items, tables);
    expect(keys(hidden.items)).toEqual(['A-1', 'A-2']);
    expect(hidden.groups.map((g) => g.size)).toEqual([0, 0]);
  });

  it('hides the group worth least of those that protect a small one', () => {
    // The total minus the projects on show is B-1, so one of A and C has to go too.
    const items = [item('A-1', 'abcd', 'A'), item('B-1', 'x', 'B'), item('C-1', 'abcde', 'C')];
    const worth = (i: Item) => (i.key === 'A-1' ? 900 : 4);
    expect([...(hideNested(items, tables).groups[0] ?? [])].sort()).toEqual(['A', 'B']);
    const byWorth = hideNested(items, tables, () => false, worth);
    expect([...(byWorth.groups[0] ?? [])].sort()).toEqual(['B', 'C']);
  });

  it('hides an epic when the project minus the epic is one person', () => {
    // A-2 is in the project and in no epic.
    const items = [item('A-1', 'abcd', 'A', 'E'), item('A-2', 'x', 'A')];
    const hidden = hideNested(items, tables);
    expect(keys(hidden.items)).toEqual(['A-1', 'A-2']);
    expect([...(hidden.groups[1] ?? [])]).toEqual(['E']);
  });

  it('shows everything when no group is small, and a ticket about nobody', () => {
    const items = [item('A-1', 'abc', 'A'), item('B-1', 'bcd', 'B'), item('B-2', '', 'B')];
    const hidden = hideNested(items, tables);
    expect(hidden.items.size + (hidden.groups[0]?.size ?? 0)).toBe(0);
  });

  it('leaves no remainder about one or two people, whatever the data', () => {
    let seed = 7;
    const rnd = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    const people = (list: Item[]) => new Set(list.flatMap((i) => i.user_ids)).size;
    for (let round = 0; round < 300; round++) {
      const items = Array.from({ length: 1 + rnd(12) }, (_, n) =>
        item(
          String(n),
          [...'abcdefg'].filter(() => rnd(3) === 0).join(''),
          `P${rnd(3)}`,
          rnd(3) === 0 ? null : `E${rnd(4)}`,
        ),
      );
      const hidden = hideNested(items, tables);
      const shown = tables.map((groupOf, t) =>
        [...groupItems(items, groupOf)].filter(([g]) => !hidden.groups[t]?.has(g)),
      );
      for (const parent of [items, ...shown.flat().map(([, list]) => list)]) {
        for (const groups of [...shown, []]) {
          const inside = groups
            .map(([, l]) => l)
            .filter((l) => l.length < parent.length && l.every((i) => parent.includes(i)));
          const rest = parent.filter((i) => hidden.items.has(i) && !inside.flat().includes(i));
          // Everything may be about too few people in all; then nothing is on show.
          if (people(items) >= MIN_GROUP_USERS) {
            expect([1, 2]).not.toContain(people(rest));
          }
        }
      }
    }
  });
});
