/**
 * Fails when a workspace is not wired into the build.
 *
 * Two independent checks, both cheap and both about failures that no other
 * gate sees:
 *
 * 1. Dockerfile COPY lines. Every Dockerfile that runs `bun install
 *    --frozen-lockfile` first copies each workspace's `package.json` so the
 *    install layer caches. A workspace missing from that list makes the frozen
 *    install fail inside Docker only; CI does not build images and `bun run
 *    build` does not either. Each `apps/*` and `packages/*` directory with a
 *    `package.json` must have a `COPY <ws>/package.json <ws>/` line in every
 *    Dockerfile that copies workspace manifests, unless listed in EXEMPT.
 *
 * 2. Node-compatibility of web-imported packages (design F26). Web production
 *    runs on Node 24, not Bun, so packages web imports must not touch `Bun.*`
 *    or `bun:*`. `packages/auth` is allowed one file, the `keychain` helper,
 *    which web never reaches at runtime.
 *
 * Usage: bun run scripts/check-workspace-wiring.ts   (wired into `bun run check`)
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/** Dockerfiles that run a frozen install over the whole workspace. */
export const DOCKERFILES = [
  'apps/web/Dockerfile',
  'apps/ingest/Dockerfile',
  'apps/github-app/Dockerfile',
  'infra/migrations-runner/Dockerfile',
  'apps/mcp/Dockerfile',
];

/**
 * Explicit exemptions: Dockerfile path -> workspaces it deliberately omits.
 * Empty today. Adding an entry is an argued decision in a diff.
 */
export const EXEMPT: Record<string, readonly string[]> = {};

/** Packages web imports at runtime on Node; must be free of Bun APIs. */
export const NODE_COMPATIBLE_PACKAGES = [
  'packages/queries',
  'packages/access',
  'packages/actions',
  'packages/oauth',
  'packages/schemas',
  'packages/auth',
];

/** Files exempt from the Bun check, per package (repo-relative, posix). */
export const BUN_EXEMPT_FILES: Record<string, RegExp> = {
  'packages/auth': /(^|\/)keychain[^/]*$/,
};

const SOURCE_FILE = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

export function listWorkspaces(root: string): string[] {
  const out: string[] = [];
  for (const group of ['apps', 'packages']) {
    const dir = join(root, group);
    if (!existsSync(dir)) {
      continue;
    }
    for (const name of readdirSync(dir).sort()) {
      if (existsSync(join(dir, name, 'package.json'))) {
        out.push(`${group}/${name}`);
      }
    }
  }
  return out;
}

/** True when the Dockerfile copies workspace manifests (so it must list all). */
export function copiesWorkspaceManifests(dockerfile: string): boolean {
  return /^\s*COPY\s+(?:apps|packages)\/[^\s/]+\/package\.json\s/m.test(dockerfile);
}

export function missingCopyLines(
  dockerfile: string,
  workspaces: readonly string[],
  exempt: readonly string[] = [],
): string[] {
  const missing: string[] = [];
  for (const ws of workspaces) {
    if (exempt.includes(ws)) {
      continue;
    }
    const line = new RegExp(
      `^\\s*COPY\\s+${escapeRegExp(ws)}/package\\.json\\s+${escapeRegExp(ws)}/?\\s*$`,
      'm',
    );
    if (!line.test(dockerfile)) {
      missing.push(ws);
    }
  }
  return missing;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function checkDockerfiles(
  root: string,
  dockerfiles: readonly string[] = DOCKERFILES,
  exempt: Record<string, readonly string[]> = EXEMPT,
): string[] {
  const workspaces = listWorkspaces(root);
  const problems: string[] = [];
  for (const rel of dockerfiles) {
    const abs = join(root, rel);
    if (!existsSync(abs)) {
      problems.push(`${rel}: Dockerfile listed in the gate does not exist`);
      continue;
    }
    const text = readFileSync(abs, 'utf8');
    if (!copiesWorkspaceManifests(text)) {
      problems.push(
        `${rel}: no workspace manifest COPY lines found; remove it from DOCKERFILES if it no longer installs the workspace`,
      );
      continue;
    }
    for (const ws of missingCopyLines(text, workspaces, exempt[rel] ?? [])) {
      problems.push(`${rel}: missing "COPY ${ws}/package.json ${ws}/"`);
    }
  }
  return problems;
}

function* walk(dir: string): Generator<string> {
  if (!existsSync(dir)) {
    return;
  }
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

const BUN_USE = /\bBun\.[A-Za-z_]|['"`]bun:[a-z]/;

export function bunUsages(text: string): number[] {
  const hits: number[] = [];
  text.split('\n').forEach((line, i) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
      return;
    }
    if (BUN_USE.test(line)) {
      hits.push(i + 1);
    }
  });
  return hits;
}

export function checkBunFree(
  root: string,
  packages: readonly string[] = NODE_COMPATIBLE_PACKAGES,
  exempt: Record<string, RegExp> = BUN_EXEMPT_FILES,
): string[] {
  const problems: string[] = [];
  for (const pkg of packages) {
    const srcDir = join(root, pkg, 'src');
    for (const abs of walk(srcDir)) {
      const rel = relative(join(root, pkg, 'src'), abs)
        .split('\\')
        .join('/');
      if (exempt[pkg]?.test(rel)) {
        continue;
      }
      for (const line of bunUsages(readFileSync(abs, 'utf8'))) {
        problems.push(
          `${pkg}/src/${rel}:${line}: Bun.* or bun:* in a package imported by web (Node runtime)`,
        );
      }
    }
  }
  return problems;
}

export function checkWorkspaceWiring(root: string): string[] {
  return [...checkDockerfiles(root), ...checkBunFree(root)];
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '..');
  const workspaces = listWorkspaces(root);
  if (workspaces.length < 5) {
    console.error(
      `check-workspace-wiring: only ${workspaces.length} workspaces found; refusing to pass on a scan that did not run.`,
    );
    process.exit(2);
  }
  const problems = checkWorkspaceWiring(root);
  if (problems.length > 0) {
    console.error(`check-workspace-wiring: ${problems.length} problem(s):\n`);
    for (const p of problems) {
      console.error(`  ${p}`);
    }
    console.error(
      '\nAdd the missing COPY line(s) to the Dockerfile(s), or remove Bun-only APIs from web-imported packages. ' +
        'Intentional omissions go in EXEMPT / BUN_EXEMPT_FILES in scripts/check-workspace-wiring.ts.',
    );
    process.exit(1);
  }
  console.log(
    `check-workspace-wiring: ${workspaces.length} workspaces wired into ${DOCKERFILES.length} Dockerfiles; no Bun APIs in web-imported packages.`,
  );
}
