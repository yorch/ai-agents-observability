import { describe, expect, it } from 'vitest';
import { whoCanBeWorkedOut } from '../test/subtracting-reader';
import {
  type DaySlice,
  endOfUtcDay,
  periodStarts,
  planDays,
  trendDayName,
  utcDay,
} from './hidden-days';

const day = (n: number) => new Date(Date.UTC(2026, 0, n));
const slice = (n: number, users: string, part = 1): DaySlice => ({
  day: day(n),
  part,
  user_ids: [...users],
});
const hiddenOf = (slices: DaySlice[]) => {
  const plan = planDays(slices);
  const days = [...new Set(slices.map((s) => s.day.getTime()))].map((t) => new Date(t));
  return {
    others: days.filter(plan.isOther).map((d) => d.getUTCDate()),
    small: days.filter((d) => plan.isHidden(d) && !plan.isOther(d)).map((d) => d.getUTCDate()),
  };
};

describe('planDays', () => {
  it('hides a small day with the day after it, and says which is which', () => {
    const days = [slice(1, 'abcd'), slice(2, 'a'), slice(3, 'abcd'), slice(4, 'abcd')];
    expect(hiddenOf(days)).toEqual({ others: [3], small: [2] });
  });

  it('hides no more once the hidden days are together about 3 developers', () => {
    const days = [slice(1, 'a'), slice(2, 'b'), slice(3, 'c'), slice(4, 'abc')];
    expect(hiddenOf(days)).toEqual({ others: [], small: [1, 2, 3] });
  });

  it('goes back a day when the small one is the last', () => {
    const days = [slice(1, 'abc'), slice(2, 'abc'), slice(3, 'a')];
    expect(hiddenOf(days)).toEqual({ others: [2], small: [3] });
  });

  it('hides a day that a period cuts into a part of one developer', () => {
    // The period from the middle of day 2 on, minus days 3 and 4, is what `a` did after noon.
    const days = [
      slice(1, 'abc'),
      slice(2, 'abc'),
      slice(2, 'a', 2),
      slice(3, 'abc', 2),
      slice(4, 'abc', 2),
    ];
    expect(hiddenOf(days)).toEqual({ others: [2, 3], small: [] });
    const enough = [slice(2, 'abc'), slice(2, 'abc', 2), slice(3, 'abc', 2)];
    expect(hiddenOf(enough)).toEqual({ others: [], small: [] });
  });

  it('decides about a past day the same way when more days come', () => {
    const days = [
      slice(1, 'abc'),
      slice(2, 'a'),
      slice(3, 'abc'),
      slice(4, 'abc'),
      slice(5, 'abc'),
    ];
    for (const n of [3, 4, 5]) {
      expect(hiddenOf(days.slice(0, n))).toEqual({ others: [3], small: [2] });
    }
  });

  it('leaves nothing to work out from any sums of days and periods, whatever the data', () => {
    let seed = 11;
    const rnd = (n: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed % n;
    };
    let hidden = 0;
    for (let round = 0; round < 150; round++) {
      // Seven people, most days a few of them, three periods that start in the middle of a day.
      const cuts = [4 + rnd(3), 9 + rnd(3), 15 + rnd(3)];
      const sessions: { day: number; part: number; user: string }[] = [];
      for (let d = 0; d < 20; d++) {
        for (const user of 'abcdefg') {
          for (const late of [0, 1]) {
            if (rnd(4) === 0) {
              const part = cuts.filter((c) => c < d || (c === d && late === 1)).length + 1;
              sessions.push({ day: d, part, user });
            }
          }
        }
      }
      const parts = [1, 2, 3, 4];
      const peopleIn = (part: number) =>
        new Set(sessions.filter((s) => s.part === part).map((s) => s.user)).size;
      if (parts.some((part) => [1, 2].includes(peopleIn(part)))) {
        continue; // Two periods minus each other: not something the days can help.
      }
      const plan = planDays(sessions.map((s) => slice(s.day + 1, s.user, s.part)));
      const which = (is: (s: (typeof sessions)[number]) => boolean) =>
        new Set(sessions.flatMap((s, i) => (is(s) ? [i] : [])));
      const answers = parts.map((part) => which((s) => s.part >= part));
      for (let d = 0; d < 20; d++) {
        if (plan.isHidden(day(d + 1))) {
          hidden++;
        } else {
          answers.push(which((s) => s.day === d));
        }
      }
      expect(
        whoCanBeWorkedOut(
          sessions.map((s) => s.user),
          answers,
        ),
      ).toBeNull();
    }
    expect(hidden).toBeGreaterThan(100);
  });
});

describe('the reader the tests play', () => {
  it('finds the person behind a total minus the rest', () => {
    const who = ['a', 'b', 'c', 'z'];
    expect(whoCanBeWorkedOut(who, [new Set([0, 1, 2, 3]), new Set([0, 1, 2])])).toContain('z');
    expect(whoCanBeWorkedOut(who, [new Set([0, 1, 2, 3])])).toBeNull();
  });
});

describe('whole days', () => {
  it('start and end at midnight UTC, whatever was asked', () => {
    expect(utcDay(new Date('2026-03-05T13:00:00Z')).toISOString()).toBe('2026-03-05T00:00:00.000Z');
    for (const until of ['2026-03-05T00:00:01Z', '2026-03-06T00:00:00Z']) {
      expect(endOfUtcDay(new Date(until)).toISOString()).toBe('2026-03-06T00:00:00.000Z');
    }
  });

  it('periods are in order and start with the oldest', () => {
    const starts = periodStarts(new Date('2026-03-15T12:00:00Z'));
    expect(starts).toEqual([...starts].sort((a, b) => a.getTime() - b.getTime()));
    expect(starts.map(trendDayName)).toEqual(
      expect.arrayContaining(['2025-09-01', '2026-02-13', '2026-03-01', '2026-03-08']),
    );
  });
});
