import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { checkPackageClosure, extractSpecifiers } from './check-package-closure';

let root: string;

function put(rel: string, content: string) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'closure-'));
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

describe('extractSpecifiers', () => {
  it('finds static, side-effect, re-export, dynamic and require specifiers', () => {
    const text = [
      "import a from './a';",
      "import type { B } from './b';",
      "import './c';",
      "export * from './d';",
      "export { e } from './e';",
      "const f = await import('./f');",
      "const g = require('./g');",
      "import {\n  h,\n  i,\n} from './h';",
    ].join('\n');
    expect(extractSpecifiers(text).sort()).toEqual([
      './a',
      './b',
      './c',
      './d',
      './e',
      './f',
      './g',
      './h',
    ]);
  });

  it('ignores specifiers inside comments', () => {
    expect(
      extractSpecifiers("// import x from './gone';\n/* import y from './gone2'; */\n"),
    ).toEqual([]);
  });
});

describe('checkPackageClosure', () => {
  it('passes a closed package, including .js specifiers and index files', () => {
    put(
      'packages/p/src/a.ts',
      "import { b } from './b.js';\nimport { c } from './dir';\nexport const a = b + c;\n",
    );
    put('packages/p/src/b.ts', 'export const b = 1;\n');
    put('packages/p/src/dir/index.ts', 'export const c = 2;\n');
    expect(checkPackageClosure(root).problems).toEqual([]);
  });

  it('flags an unresolved relative import (module moved before its dependency)', () => {
    put('packages/p/src/a.ts', "import { x } from './not-moved-yet';\n");
    const { problems } = checkPackageClosure(root);
    expect(problems).toHaveLength(1);
    expect(problems[0]?.reason).toContain('does not resolve');
  });

  it('flags a relative import that escapes the package src', () => {
    put('apps/web/src/lib/x.ts', 'export const x = 1;\n');
    put('packages/p/src/a.ts', "import { x } from '../../../apps/web/src/lib/x';\n");
    const { problems } = checkPackageClosure(root);
    expect(problems[0]?.reason).toContain('escapes');
  });

  it('flags @/ aliases and next/react imports, allows bare third-party and workspace imports', () => {
    put(
      'packages/p/src/a.ts',
      [
        "import a from '@/lib/prisma';",
        "import b from 'next/headers';",
        "import c from 'react';",
        "import d from 'zod';",
        "import e from '@ai-agents-observability/db';",
      ].join('\n'),
    );
    const specs = checkPackageClosure(root).problems.map((p) => p.specifier);
    expect(specs).toEqual(['@/lib/prisma', 'next/headers', 'react']);
  });

  it('honours exemptions and counts scanned files', () => {
    put('packages/p/src/a.ts', "import c from 'react';\n");
    const r = checkPackageClosure(root, { 'packages/p/src/a.ts': ['react'] });
    expect(r.problems).toEqual([]);
    expect(r.files).toBe(1);
  });

  it('skips packages without a src directory', () => {
    put('packages/q/package.json', '{}');
    expect(checkPackageClosure(root)).toEqual({ files: 0, problems: [] });
  });
});
