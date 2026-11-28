/**
 * Fails when a package's source is not closed under its imports.
 *
 * The extraction plan moves modules from `apps/web/src/lib` into
 * `packages/*`. A module moved before one of its dependencies keeps a relative
 * import that no longer resolves, or drags an `@/` alias, `next/*` or `react`
 * import into a package that must run outside Next (apps/mcp, Node 24 web
 * server code, tests). TypeScript catches some of this only when the importing
 * file happens to be type-checked in the right project; this gate states the
 * rule directly for every `packages/*` `src` tree:
 *
 *   - a relative import must resolve to a file inside the same package `src`
 *   - no `@/` alias imports (web-only path alias)
 *   - no `next`, `next/*`, `react`, `react-dom`, `react/*` imports
 *
 * Usage: bun run scripts/check-package-closure.ts   (wired into `bun run check`)
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

/**
 * Per-package, per-specifier-pattern exemptions (repo-relative file path ->
 * forbidden-import specifiers allowed there). Empty by default; add an entry
 * only with an argument in the diff.
 */
export const EXEMPT: Record<string, readonly string[]> = {};

export interface Violation {
  file: string;
  reason: string;
  specifier: string;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

const IMPORT_PATTERNS = [
  /\b(?:import|export)\s+(?:type\s+)?[^'";]*?\sfrom\s*['"]([^'"]+)['"]/g,
  /\bimport\s*['"]([^'"]+)['"]/g,
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
];

export function extractSpecifiers(text: string): string[] {
  const code = stripComments(text);
  const found = new Set<string>();
  for (const pattern of IMPORT_PATTERNS) {
    for (const m of code.matchAll(pattern)) {
      if (m[1]) {
        found.add(m[1]);
      }
    }
  }
  return [...found];
}

const EXTENSION_SWAP: Record<string, string[]> = {
  '.cjs': ['.cts'],
  '.js': ['.ts', '.tsx'],
  '.jsx': ['.tsx'],
  '.mjs': ['.mts'],
};

export function resolvesToFile(base: string): boolean {
  const candidates = [base];
  for (const ext of ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.json']) {
    candidates.push(base + ext);
  }
  for (const ext of ['.ts', '.tsx', '.js', '.json']) {
    candidates.push(join(base, `index${ext}`));
  }
  for (const [from, tos] of Object.entries(EXTENSION_SWAP)) {
    if (base.endsWith(from)) {
      for (const to of tos) {
        candidates.push(base.slice(0, -from.length) + to);
      }
    }
  }
  return candidates.some((c) => existsSync(c) && statSync(c).isFile());
}

function isForbiddenFramework(spec: string): boolean {
  return (
    spec === 'next' ||
    spec.startsWith('next/') ||
    spec === 'react' ||
    spec.startsWith('react/') ||
    spec === 'react-dom' ||
    spec.startsWith('react-dom/')
  );
}

export function checkFile(
  absFile: string,
  srcRoot: string,
  repoRoot: string,
  exempt: Record<string, readonly string[]> = EXEMPT,
): Violation[] {
  const rel = relative(repoRoot, absFile).split('\\').join('/');
  const allowed = exempt[rel] ?? [];
  const out: Violation[] = [];
  for (const spec of extractSpecifiers(readFileSync(absFile, 'utf8'))) {
    if (allowed.includes(spec)) {
      continue;
    }
    if (spec.startsWith('@/')) {
      out.push({ file: rel, reason: 'web-only "@/" alias import', specifier: spec });
    } else if (isForbiddenFramework(spec)) {
      out.push({ file: rel, reason: 'next/react import in a package', specifier: spec });
    } else if (spec.startsWith('.')) {
      const target = resolve(dirname(absFile), spec);
      const inside = relative(srcRoot, target);
      if (inside.startsWith('..')) {
        out.push({ file: rel, reason: 'relative import escapes the package src', specifier: spec });
      } else if (!resolvesToFile(target)) {
        out.push({
          file: rel,
          reason: 'relative import does not resolve inside the package',
          specifier: spec,
        });
      }
    }
  }
  return out;
}

function* walk(dir: string): Generator<string> {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'generated') {
      continue;
    }
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) {
      yield* walk(abs);
    } else if (SOURCE_FILE.test(name)) {
      yield abs;
    }
  }
}

export function checkPackageClosure(
  repoRoot: string,
  exempt: Record<string, readonly string[]> = EXEMPT,
): { problems: Violation[]; files: number } {
  const pkgsDir = join(repoRoot, 'packages');
  const problems: Violation[] = [];
  let files = 0;
  if (!existsSync(pkgsDir)) {
    return { files, problems };
  }
  for (const name of readdirSync(pkgsDir).sort()) {
    const srcRoot = join(pkgsDir, name, 'src');
    if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
      continue;
    }
    for (const file of walk(srcRoot)) {
      files++;
      problems.push(...checkFile(file, srcRoot, repoRoot, exempt));
    }
  }
  return { files, problems };
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '..');
  const { files, problems } = checkPackageClosure(root);
  if (files < 20) {
    console.error(
      `check-package-closure: only ${files} package source files seen; refusing to pass on a scan that did not run.`,
    );
    process.exit(2);
  }
  if (problems.length > 0) {
    console.error(`check-package-closure: ${problems.length} violation(s):\n`);
    for (const v of problems) {
      console.error(`  ${v.file}: ${v.reason}: '${v.specifier}'`);
    }
    console.error(
      '\nA moved module set must be closed under imports. Move the missing dependency first, or break the import ' +
        '(inject it as an argument). See docs/mcp/DESIGN.md section 3.3.',
    );
    process.exit(1);
  }
  console.log(`check-package-closure: ${files} package source files, all closed under imports.`);
}
