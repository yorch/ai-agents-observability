import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const versionPattern = /^\d+\.\d+\.\d+$/;

export function releaseManifestPaths(): string[] {
  const rootManifest = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8')) as {
    workspaces?: string[] | { packages?: string[] };
  };
  const patterns = Array.isArray(rootManifest.workspaces)
    ? rootManifest.workspaces
    : rootManifest.workspaces?.packages;
  if (!patterns || patterns.length === 0) {
    throw new Error('Root package.json does not declare any workspaces');
  }

  const paths = new Set<string>(['package.json']);
  for (const pattern of patterns) {
    const manifests = [
      ...new Bun.Glob(`${pattern.replace(/\/$/, '')}/package.json`).scanSync({
        cwd: root,
        onlyFiles: true,
      }),
    ];
    if (manifests.length === 0) {
      throw new Error(`Workspace pattern has no manifests: ${pattern}`);
    }
    for (const path of manifests) {
      const manifest = JSON.parse(readFileSync(resolve(root, path), 'utf8')) as {
        release?: boolean;
      };
      if (manifest.release !== false) {
        paths.add(path);
      }
    }
  }
  return [...paths].sort();
}

export function assertReleaseVersion(version: string): void {
  if (!versionPattern.test(version)) {
    throw new Error(`Expected a stable semantic version (X.Y.Z), got: ${version}`);
  }
}

/**
 * Files outside package.json that name the release. Each one is something an
 * operator deploys from, so a stale version there installs an old release
 * against the current compose file or chart.
 */
export const pinnedFiles: { path: string; pattern: RegExp }[] = [
  // APP_IMAGE_WEB=ghcr.io/yorch/ai-agents-observability/web:v3.3.0
  {
    path: '.env.production.example',
    pattern: /^(APP_IMAGE_[A-Z]+=ghcr\.io\/yorch\/ai-agents-observability\/[a-z-]+:v)(\S+)()$/gm,
  },
  // Chart version, and appVersion (the chart's default image tag).
  {
    path: 'deploy/helm/ai-agents-observability/Chart.yaml',
    pattern: /^((?:version|appVersion): "?)([^"\s]+)("?)$/gm,
  },
];

/** Rewrite every version `pattern` captures; throws when it matches nothing. */
export function updatePinnedVersions(text: string, pattern: RegExp, version: string): string {
  if (pinnedVersions(text, pattern).length === 0) {
    throw new Error(`No release version found for ${pattern}`);
  }
  return text.replace(
    pattern,
    (_match, prefix: string, _old: string, suffix: string) => `${prefix}${version}${suffix}`,
  );
}

export function pinnedVersions(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].map((match) => match[2] as string);
}

async function readManifest(path: string): Promise<Record<string, unknown>> {
  return Bun.file(resolve(root, path)).json();
}

function workspacePaths(manifestPaths: string[]): string[] {
  return manifestPaths.filter((path) => path !== 'package.json').map((path) => path.slice(0, -13));
}

function lockfileVersions(lockText: string): Record<string, string | undefined> {
  const lock = Bun.JSONC.parse(lockText) as {
    workspaces?: Record<string, { version?: string }>;
  };
  if (!lock.workspaces) {
    throw new Error('bun.lock does not contain workspaces');
  }
  return Object.fromEntries(
    Object.entries(lock.workspaces).map(([path, workspace]) => [path, workspace.version]),
  );
}

export function updateLockfileWorkspaceVersions(
  lockText: string,
  workspaces: string[],
  version: string,
): string {
  const versions = lockfileVersions(lockText);
  let updatedLock = lockText;

  for (const workspace of workspaces) {
    if (!(workspace in versions)) {
      throw new Error(`Workspace missing from bun.lock: ${workspace}`);
    }
    const start = updatedLock.indexOf(`    "${workspace}": {`);
    if (start < 0) {
      throw new Error(`Workspace block missing from bun.lock: ${workspace}`);
    }
    const end = updatedLock.indexOf('\n    "', start + 1);
    const blockEnd = end < 0 ? updatedLock.length : end;
    const block = updatedLock.slice(start, blockEnd);
    const updated = block.replace(
      /(\n {6}"version": ")[^"]+("[,])/,
      (_match, prefix: string, suffix: string) => `${prefix}${version}${suffix}`,
    );
    if (updated === block && versions[workspace] !== version) {
      throw new Error(`Workspace version missing from bun.lock: ${workspace}`);
    }
    updatedLock = `${updatedLock.slice(0, start)}${updated}${updatedLock.slice(blockEnd)}`;
  }

  return updatedLock;
}

async function setVersions(version: string): Promise<void> {
  const manifestPaths = releaseManifestPaths();
  for (const path of manifestPaths) {
    const manifest = await readManifest(path);
    manifest.version = version;
    await Bun.write(resolve(root, path), `${JSON.stringify(manifest, null, 2)}\n`);
    console.log(`${path}: ${version}`);
  }
  const lockPath = resolve(root, 'bun.lock');
  const lockText = readFileSync(lockPath, 'utf8');
  await Bun.write(
    lockPath,
    updateLockfileWorkspaceVersions(lockText, workspacePaths(manifestPaths), version),
  );
  console.log(`bun.lock workspaces: ${version}`);
  for (const { path, pattern } of pinnedFiles) {
    const file = resolve(root, path);
    await Bun.write(file, updatePinnedVersions(readFileSync(file, 'utf8'), pattern, version));
    console.log(`${path}: ${version}`);
  }
}

async function checkVersions(version: string): Promise<void> {
  const manifestPaths = releaseManifestPaths();
  const mismatches: string[] = [];
  for (const path of manifestPaths) {
    const manifest = await readManifest(path);
    if (manifest.version !== version) {
      mismatches.push(`${path}: ${String(manifest.version)}`);
    }
  }

  const versions = lockfileVersions(readFileSync(resolve(root, 'bun.lock'), 'utf8'));
  for (const workspace of workspacePaths(manifestPaths)) {
    if (versions[workspace] !== version) {
      mismatches.push(`bun.lock#${workspace}: ${String(versions[workspace])}`);
    }
  }

  for (const { path, pattern } of pinnedFiles) {
    const found = pinnedVersions(readFileSync(resolve(root, path), 'utf8'), pattern);
    if (found.length === 0 || found.some((v) => v !== version)) {
      mismatches.push(`${path}: ${found.join(', ') || 'no version found'}`);
    }
  }

  if (mismatches.length > 0) {
    throw new Error(`Expected every package version to be ${version}:\n${mismatches.join('\n')}`);
  }

  console.log(
    `All ${manifestPaths.length} package manifests, bun.lock and ${pinnedFiles.map((f) => f.path).join(', ')} are version ${version}.`,
  );
}

if (import.meta.main) {
  const [command, version] = Bun.argv.slice(2);
  if (command === 'list') {
    // What release.yml stages for the release commit (plus bun.lock and CHANGELOG.md).
    console.log([...releaseManifestPaths(), ...pinnedFiles.map((f) => f.path)].join('\n'));
  } else {
    if ((command !== 'set' && command !== 'check') || !version) {
      throw new Error('Usage: bun scripts/release-version.ts list | <set|check> X.Y.Z');
    }
    assertReleaseVersion(version);
    await (command === 'set' ? setVersions(version) : checkVersions(version));
  }
}
