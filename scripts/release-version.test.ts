import { describe, expect, it } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { pinnedFiles, pinnedVersions, updatePinnedVersions } from './release-version';

const root = join(import.meta.dir, '..');
const read = (path: string) => readFileSync(join(root, path), 'utf8');

describe('release-version pinned files', () => {
  it('a release rewrites every image pin and both chart versions', () => {
    const counts = pinnedFiles.map(({ path, pattern }) => {
      const updated = updatePinnedVersions(read(path), pattern, '99.8.7');
      const found = pinnedVersions(updated, pattern);
      expect(new Set(found)).toEqual(new Set(['99.8.7']));
      return found.length;
    });
    // web, ingest, github-app, mcp, migrations-runner; then version + appVersion.
    expect(counts).toEqual([5, 2]);
  });

  it('the env template pins every image docker-compose.prod.yml pulls', () => {
    const used = [
      ...read('docker-compose.prod.yml').matchAll(/image: \$\{(APP_IMAGE_[A-Z]+):-(\S+):main\}/g),
    ].map((m) => `${m[1]}=${m[2]}`);
    const pinned = [
      ...read('.env.production.example').matchAll(/^(APP_IMAGE_[A-Z]+=\S+):v[\d.]+$/gm),
    ].map((m) => m[1] as string);
    expect(used.length).toBe(5);
    expect(pinned.sort()).toEqual(used.sort());
  });

  it('refuses a file whose pins no longer match', () => {
    const { pattern } = pinnedFiles[0] as (typeof pinnedFiles)[number];
    expect(() => updatePinnedVersions('APP_IMAGE_WEB=other:1\n', pattern, '1.0.0')).toThrow();
  });
});
