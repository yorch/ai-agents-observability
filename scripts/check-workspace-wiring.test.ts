import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  bunUsages,
  checkBunFree,
  checkDockerfiles,
  copiesWorkspaceManifests,
  listWorkspaces,
  missingCopyLines,
} from './check-workspace-wiring';

let root: string;

function put(rel: string, content: string) {
  const abs = join(root, rel);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
}

const dockerfile = (wss: string[]) =>
  `FROM oven/bun\nCOPY bun.lock package.json ./\n${wss.map((w) => `COPY ${w}/package.json ${w}/`).join('\n')}\nRUN bun install --frozen-lockfile\n`;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wiring-'));
  put('apps/a/package.json', '{}');
  put('packages/b/package.json', '{}');
  put('packages/nopkg/readme.md', 'not a workspace');
});

afterEach(() => {
  rmSync(root, { force: true, recursive: true });
});

describe('listWorkspaces', () => {
  it('lists only directories with a package.json', () => {
    expect(listWorkspaces(root)).toEqual(['apps/a', 'packages/b']);
  });
});

describe('missingCopyLines', () => {
  it('passes when every workspace has a COPY line', () => {
    expect(
      missingCopyLines(dockerfile(['apps/a', 'packages/b']), ['apps/a', 'packages/b']),
    ).toEqual([]);
  });

  it('reports the workspace that is missing', () => {
    expect(missingCopyLines(dockerfile(['apps/a']), ['apps/a', 'packages/b'])).toEqual([
      'packages/b',
    ]);
  });

  it('does not accept a prefix match (packages/b vs packages/bb)', () => {
    expect(missingCopyLines(dockerfile(['packages/bb']), ['packages/b'])).toEqual(['packages/b']);
  });

  it('honours the exemption list', () => {
    expect(
      missingCopyLines(dockerfile(['apps/a']), ['apps/a', 'packages/b'], ['packages/b']),
    ).toEqual([]);
  });
});

describe('copiesWorkspaceManifests', () => {
  it('detects manifest COPY lines and ignores other Dockerfiles', () => {
    expect(copiesWorkspaceManifests(dockerfile(['apps/a']))).toBe(true);
    expect(copiesWorkspaceManifests('FROM scratch\nCOPY x /y\n')).toBe(false);
  });
});

describe('checkDockerfiles', () => {
  it('flags a missing COPY line and a missing Dockerfile', () => {
    put('d1/Dockerfile', dockerfile(['apps/a']));
    const problems = checkDockerfiles(root, ['d1/Dockerfile', 'nope/Dockerfile'], {});
    expect(problems).toContain('d1/Dockerfile: missing "COPY packages/b/package.json packages/b/"');
    expect(problems.some((p) => p.startsWith('nope/Dockerfile'))).toBe(true);
  });

  it('is clean when complete, and respects exemptions', () => {
    put('d1/Dockerfile', dockerfile(['apps/a', 'packages/b']));
    put('d2/Dockerfile', dockerfile(['apps/a']));
    expect(checkDockerfiles(root, ['d1/Dockerfile'], {})).toEqual([]);
    expect(checkDockerfiles(root, ['d2/Dockerfile'], { 'd2/Dockerfile': ['packages/b'] })).toEqual(
      [],
    );
  });
});

describe('bunUsages', () => {
  it('finds Bun globals and bun: imports but not comments', () => {
    const text = [
      "import { x } from 'bun:sqlite';",
      'const f = Bun.file("a");',
      '// Bun.file is mentioned here',
      ' * bun:test',
    ].join('\n');
    expect(bunUsages(text)).toEqual([1, 2]);
  });
});

describe('checkBunFree', () => {
  it('flags Bun use in a listed package and skips exempt files', () => {
    put('packages/b/src/ok.ts', 'export const a = 1;\n');
    put('packages/b/src/bad.ts', 'export const a = Bun.env.X;\n');
    put('packages/auth/src/keychain.ts', "import 'bun:ffi';\n");
    put('packages/auth/src/other.ts', "import 'bun:ffi';\n");
    const problems = checkBunFree(root, ['packages/b', 'packages/auth'], {
      'packages/auth': /(^|\/)keychain[^/]*$/,
    });
    expect(problems).toEqual([
      'packages/b/src/bad.ts:1: Bun.* or bun:* in a package imported by web (Node runtime)',
      'packages/auth/src/other.ts:1: Bun.* or bun:* in a package imported by web (Node runtime)',
    ]);
  });
});
