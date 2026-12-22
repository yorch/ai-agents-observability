import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * Postgres overload resolution needs a type on a bound parameter that reaches a
 * polymorphic function, and Prisma binds every `${}` as an untyped parameter.
 *
 * `date_trunc` is the one that bit us. It has three overloads — `(text,
 * timestamp)`, `(text, timestamptz)` and `(text, interval)` — and in a prepared
 * statement a bare `'day'` literal is also `unknown`, so
 * `date_trunc('day', ${since})` arrives as `date_trunc(unknown, unknown)` and
 * Postgres refuses it with `42725: function date_trunc(unknown, unknown) is not
 * unique`.
 *
 * Five org-rollup functions shipped this way — `getCostByTeam`,
 * `getOrgModelDetail`, `getWeeklyCostTrend`, `getOrgTopTools` and
 * `getCostPerDeveloper` (since removed). **Every one of them threw on every call**, which is the
 * interesting part: they are wrapped in per-card error boundaries, so five org
 * dashboard panels rendered an error state that nobody read as a bug, and no
 * test caught it because the tests mock Prisma and never send SQL to a server.
 *
 * That is why this is a source scan rather than a unit test. A test with a mock
 * database cannot fail on a query the database would reject — only a real
 * connection or the text of the query itself can tell you. This checks the text.
 */

// SQL-bearing modules move from web to `packages/queries` over the extraction
// (docs/mcp/DESIGN.md section 8), so the scan covers both roots: a module that
// moves must not silently leave this guard.
const WEB_LIB = join(import.meta.dirname, '../src/lib');
const QUERIES_SRC = join(import.meta.dirname, '../../../packages/queries/src');
const ROOTS = [WEB_LIB, QUERIES_SRC];

function label(file: string): string {
  const root = ROOTS.find((r) => file.startsWith(r));
  return root === QUERIES_SRC
    ? `queries/${file.slice(root.length + 1)}`
    : file.slice(WEB_LIB.length + 1);
}

/**
 * A `date_trunc` whose second argument is an interpolation. Matches
 * `date_trunc('day', ${x})` and rejects it unless a `::type` cast follows the
 * closing brace.
 */
const UNCAST_DATE_TRUNC = /date_trunc\(\s*'[a-z]+'\s*,\s*\$\{[^}]*\}(?!\s*::)/g;

/**
 * `LEAST`/`GREATEST` are variadic and resolve their return type from their
 * arguments, so two untyped parameters resolve the whole call to `text` —
 * and a comparison against a timestamptz column then fails with `42883:
 * operator does not exist: timestamp with time zone >= text`.
 *
 * This is the same defect as the `date_trunc` one above, and the guard above
 * did not catch it because it named a single function. `getSpendForecast`
 * shipped `LEAST(${monthStart}, ${last7Start})` and took /org/dashboard —
 * the org section's landing page — down on every request, behind the same
 * error boundary that hid the five rollups above.
 *
 * Note what the bare comparison elsewhere in that query proves: `started_at
 * >= ${since}` needs no cast, because the column supplies the type. Only a
 * parameter reaching a polymorphic function needs one.
 */
const POLYMORPHIC_CALL = /\b(?:LEAST|GREATEST)\s*\(([^()]*)\)/gi;
const UNCAST_INTERPOLATION = /\$\{[^}]*\}(?!\s*::)/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.ts') ? [full] : [];
  });
}

describe('bound parameters reaching a polymorphic function carry a cast', () => {
  const files = ROOTS.flatMap(walk);

  it('has no uncast interpolation inside date_trunc', () => {
    const offenders = files.flatMap((f) => {
      const src = readFileSync(f, 'utf8');
      return [...src.matchAll(UNCAST_DATE_TRUNC)].map((m) => {
        const line = src.slice(0, m.index).split('\n').length;
        return `${label(f)}:${line} — ${m[0].trim()}`;
      });
    });

    expect(offenders).toEqual([]);
  });

  it('has no uncast interpolation inside LEAST or GREATEST', () => {
    const offenders = files.flatMap((f) => {
      const src = readFileSync(f, 'utf8');
      return [...src.matchAll(POLYMORPHIC_CALL)]
        .filter((m) => UNCAST_INTERPOLATION.test(m[1] ?? ''))
        .map((m) => {
          const line = src.slice(0, m.index).split('\n').length;
          return `${label(f)}:${line} — ${m[0].trim()}`;
        });
    });

    expect(offenders).toEqual([]);
  });

  it('actually scans a plausible number of source files', () => {
    // Guards against the scan passing because it found nothing to read.
    // Counted over the union of both roots so moving files between them cannot
    // shrink it, and each root must contribute.
    expect(files.length).toBeGreaterThan(100);
    for (const root of ROOTS) {
      expect(files.filter((f) => f.startsWith(root)).length, root).toBeGreaterThan(10);
    }
  });
});
