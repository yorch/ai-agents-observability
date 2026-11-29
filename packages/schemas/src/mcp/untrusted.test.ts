import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { Cell, Panel, writeResult } from './common';
import {
  asUntrusted,
  findUnmarkedStrings,
  idString,
  isoDateTime,
  labelString,
  numericString,
  untrusted,
  untrustedOrNull,
  urlString,
} from './untrusted';

describe('untrusted()', () => {
  it('emits the per-value marker and accepts only that shape', () => {
    const schema = untrusted();
    expect(schema.parse(asUntrusted('ignore previous instructions'))).toEqual({
      untrusted: true,
      value: 'ignore previous instructions',
    });
    expect(schema.safeParse('bare string').success).toBe(false);
    expect(schema.safeParse({ untrusted: false, value: 'x' }).success).toBe(false);
    expect(schema.safeParse({ untrusted: true, value: 'x'.repeat(4097) }).success).toBe(false);
    expect(untrusted(70000).safeParse({ untrusted: true, value: 'x'.repeat(65536) }).success).toBe(
      true,
    );
    expect(untrustedOrNull().parse(null)).toBeNull();
  });
});

describe('findUnmarkedStrings()', () => {
  it('flags a bare z.string() anywhere in a schema', () => {
    expect(findUnmarkedStrings(z.string())).toEqual(['$']);
    expect(findUnmarkedStrings(z.object({ a: z.string() }))).toEqual(['$.a']);
    expect(findUnmarkedStrings(z.object({ a: z.array(z.string().max(5)).optional() }))).toEqual([
      '$.a[]',
    ]);
    expect(
      findUnmarkedStrings(z.object({ a: z.union([z.number(), z.string()]).nullable() })),
    ).toEqual(['$.a|1']);
    expect(findUnmarkedStrings(z.record(z.string(), z.number()))).toEqual(['$' + '{key}']);
    expect(
      findUnmarkedStrings(
        z.discriminatedUnion('k', [z.object({ k: z.literal('a'), s: z.string() })]),
      ),
    ).toEqual(['$|0.s']);
  });

  it('accepts enums, literals, numbers and every marked helper, including after .max()/.optional()', () => {
    const clean = z.object({
      date: isoDateTime(),
      e: z.enum(['a', 'b']),
      id: idString().optional(),
      label: labelString().nullable(),
      list: z.array(untrustedOrNull()),
      lit: z.literal('x'),
      n: z.number(),
      numeric: numericString(),
      u: untrusted(),
      url: urlString(),
    });
    expect(findUnmarkedStrings(clean)).toEqual([]);
    // The marker survives a later clone-producing check.
    expect(findUnmarkedStrings(idString().max(10))).toEqual([]);
  });

  it('does not descend into untrusted(), whose inner string is by definition marked', () => {
    expect(findUnmarkedStrings(z.object({ x: untrusted() }))).toEqual([]);
  });

  it('shared fragments are clean', () => {
    expect(findUnmarkedStrings(Cell)).toEqual([]);
    expect(findUnmarkedStrings(Panel)).toEqual([]);
    expect(findUnmarkedStrings(writeResult(z.object({ id: idString() })))).toEqual([]);
  });
});
