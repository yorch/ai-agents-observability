import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

/**
 * The `run_kind` guard (P13-012), scanned across every root a query can live in.
 *
 * The filter lives in two database views, so the question is fully decidable:
 * **does any query name a base table?** A read of `interactive_sessions` cannot be
 * missing its guard. A read of `sessions` is either a mistake or a documented
 * exception, and saying which is a one-line `run-kind-exempt:` marker.
 *
 * The ORM half is structural too: `getPrisma()` is extended by
 * `withInteractiveOnly`, and the one escape hatch, `getAllRunsPrisma(reason)`,
 * must be argued for at each call site with the same marker.
 *
 * This scanner spans all roots so modules can move between them (web -> queries
 * -> mcp) without the guard going blind. Thresholds are therefore **aggregate**
 * (over the union of roots), plus "every root that exists contributes a file" so
 * an emptied or mis-pointed root cannot pass silently.
 *
 * `apps/web/src/app` was never scanned before. Its pre-existing offenders are
 * listed in `run-kind-baseline.json` as a ratchet: a new offender fails, and a
 * baselined file that became clean must be removed from the list.
 */

const REPO = join(import.meta.dirname, '../../..');

const ROOTS = [
  'apps/web/src/lib',
  'apps/web/src/app',
  'packages/queries/src',
  'apps/mcp/src',
] as const;

const DB_ACCESSORS = 'packages/queries/src/db.ts';

/** A base-table read in raw SQL. The view names do not match — that is the point. */
const BASE_TABLE = /\b(?:FROM|JOIN)\s+(sessions|events)\b(?!_)/g;
/** A call (not the declaration) of the unguarded accessor. */
const ALL_RUNS_CALL = /(?<!function\s)\bgetAllRunsPrisma\(/g;

/**
 * A read that legitimately sees every run says so within a few lines of itself.
 * Deliberately proximity-based rather than file-level: a file-wide opt-out would
 * exempt every future query someone adds to it.
 */
const EXEMPT = /run-kind-exempt:/;
const EXEMPT_WINDOW = 12;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) {
      return entry === 'node_modules' ? [] : walk(full);
    }
    return /\.tsx?$/.test(full) && !/\.d\.ts$/.test(full) ? [full] : [];
  });
}

const rel = (f: string) => relative(REPO, f).split('\\').join('/');

const presentRoots = ROOTS.filter((r) => existsSync(join(REPO, r)));
const filesByRoot = new Map(
  presentRoots.map((r) => [
    r,
    walk(join(REPO, r)).filter((f) => !/(?:^|\/)run-kind\.ts$/.test(rel(f))),
  ]),
);
const files = [...filesByRoot.values()].flat();

function unexempted(src: string, pattern: RegExp): string[] {
  const lines = src.split('\n');
  const offenders: string[] = [];
  for (const m of src.matchAll(pattern)) {
    const lineNo = src.slice(0, m.index).split('\n').length;
    const context = lines.slice(Math.max(0, lineNo - 1 - EXEMPT_WINDOW), lineNo).join('\n');
    if (!EXEMPT.test(context)) {
      offenders.push(`line ${lineNo}: ${m[0]}`);
    }
  }
  return offenders;
}

/** file (repo-relative) -> offending reads, for both the SQL and the ORM rule. */
function findOffenders(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    const path = rel(f);
    const src = readFileSync(f, 'utf8');
    const found = [
      ...unexempted(src, BASE_TABLE),
      ...(path === DB_ACCESSORS ? [] : unexempted(src, ALL_RUNS_CALL)),
    ];
    if (found.length > 0) {
      out.set(path, found);
    }
  }
  return out;
}

const baseline: string[] = JSON.parse(
  readFileSync(join(import.meta.dirname, 'run-kind-baseline.json'), 'utf8'),
).files;

describe('scan coverage is not vacuous', () => {
  it('finds the web lib and queries roots, and every existing root contributes a file', () => {
    expect(presentRoots).toContain('apps/web/src/lib');
    expect(presentRoots).toContain('apps/web/src/app');
    expect(presentRoots).toContain('packages/queries/src');
    for (const [root, rootFiles] of filesByRoot) {
      expect(rootFiles.length, `root ${root} contributed no files`).toBeGreaterThan(0);
    }
  });

  it('scans a plausible number of source files across all roots', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('actually reads the views, so the scan is not passing on an empty codebase', () => {
    const viewReads = files
      .map((f) => readFileSync(f, 'utf8'))
      .join('\n')
      .match(/\b(?:FROM|JOIN)\s+interactive_(?:sessions|events)\b/g);
    expect(viewReads?.length ?? 0).toBeGreaterThan(50);
  });
});

describe('human-facing queries read the filtered views, not the base tables', () => {
  const offenders = findOffenders();

  it('names no base table, and calls getAllRunsPrisma with no marker, outside the baseline', () => {
    const fresh = [...offenders].filter(([file]) => !baseline.includes(file));
    expect(fresh.map(([file, found]) => `${file} ${found.join('; ')}`)).toEqual([]);
  });

  it('ratchet: a baselined file that is now clean must be removed from the baseline', () => {
    expect(baseline.filter((file) => !offenders.has(file))).toEqual([]);
  });

  it('ratchet: the baseline may only name pages and routes under apps/web/src/app', () => {
    expect(baseline.filter((file) => !file.startsWith('apps/web/src/app/'))).toEqual([]);
  });
});

describe('Prisma ORM reads are guarded by the client, not by call sites', () => {
  const factory = readFileSync(join(REPO, DB_ACCESSORS), 'utf8');

  it('applies the extension in getPrisma', () => {
    expect(factory).toMatch(/withInteractiveOnly\(/);
    expect(factory).toMatch(/export function getPrisma/);
    expect(factory).toMatch(/export function getAllRunsPrisma/);
  });

  it('does not cache under the global key packages/db already owns', () => {
    // The bug this pins was silent and total: `packages/db` publishes a
    // module-level singleton on `globalThis._prisma` outside production, so a
    // cache keyed the same way was pre-populated with an **unguarded** client
    // before `getPrisma()` ever ran. Every guarded read then went through the
    // unguarded client, and nothing failed — the extension simply never applied.
    expect(factory).not.toMatch(/globalForPrisma\._prisma\b/);
  });

  it('flags an unmarked getAllRunsPrisma call and a bare base-table read (detector self-check)', () => {
    expect(unexempted('const c = getAllRunsPrisma("x");', ALL_RUNS_CALL)).toHaveLength(1);
    expect(
      unexempted('// run-kind-exempt: drill-down\nconst c = getAllRunsPrisma("x");', ALL_RUNS_CALL),
    ).toHaveLength(0);
    expect(unexempted('SELECT 1 FROM sessions s', BASE_TABLE)).toHaveLength(1);
    expect(unexempted('SELECT 1 FROM interactive_sessions s', BASE_TABLE)).toHaveLength(0);
  });
});
