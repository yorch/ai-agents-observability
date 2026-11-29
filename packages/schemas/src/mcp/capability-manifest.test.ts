/// <reference types="node" />

import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { CAPABILITY_MANIFEST, excludedCapabilities } from './capability-manifest';
import { TOOL_BY_NAME } from './tools/index';

// Locate apps/web/src/app from this file: packages/schemas/src/mcp -> repo root.
const here = dirname(fileURLToPath(import.meta.url));
const WEB_APP = join(here, '..', '..', '..', '..', 'apps', 'web', 'src', 'app');

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

const rel = (file: string): string => relative(WEB_APP, file).split(sep).join('/');

function discover(): string[] {
  const ids: string[] = [];
  for (const file of walk(WEB_APP)) {
    const path = rel(file);
    const base = path.split('/').pop();
    const source = readFileSync(file, 'utf8');
    if (base === 'page.tsx') {
      const dir = path.slice(0, -'page.tsx'.length).replace(/\/$/, '');
      ids.push(`page:/${dir}`);
    } else if (base === 'route.ts') {
      for (const m of source.matchAll(
        /^export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/gm,
      )) {
        ids.push(`route:${path}#${m[1]}`);
      }
    } else if (base === 'actions.ts' && /^['"]use server['"]/m.test(source)) {
      for (const m of source.matchAll(/^export\s+(?:async\s+)?(?:function|const)\s+(\w+)/gm)) {
        ids.push(`action:${path}#${m[1]}`);
      }
    }
  }
  return ids;
}

describe('capability manifest', () => {
  const discovered = discover();

  it('finds the web capabilities it is checking against', () => {
    // Guards against the scanner silently matching nothing.
    expect(discovered.filter((i) => i.startsWith('action:')).length).toBeGreaterThanOrEqual(26);
    expect(discovered.filter((i) => i.startsWith('route:')).length).toBeGreaterThanOrEqual(20);
    expect(discovered.filter((i) => i.startsWith('page:')).length).toBeGreaterThanOrEqual(70);
  });

  it('has an entry for every page, route handler and server action in apps/web', () => {
    const missing = discovered.filter((id) => !(id in CAPABILITY_MANIFEST));
    expect(missing, `capabilities with no tool and no exclusion:\n${missing.join('\n')}`).toEqual(
      [],
    );
  });

  it('has no stale entries (every non-virtual id still exists in apps/web)', () => {
    const live = new Set(discovered);
    const stale = Object.keys(CAPABILITY_MANIFEST).filter(
      (id) => !id.startsWith('virtual:') && !live.has(id),
    );
    expect(stale).toEqual([]);
  });

  it('gives every entry either at least one existing tool or a reason', () => {
    for (const [id, entry] of Object.entries(CAPABILITY_MANIFEST)) {
      if ('tools' in entry) {
        expect(entry.tools.length, id).toBeGreaterThan(0);
        for (const name of entry.tools) {
          expect(TOOL_BY_NAME.has(name), `${id} -> ${name}`).toBe(true);
        }
      } else {
        expect(entry.excluded.length, id).toBeGreaterThan(10);
      }
    }
  });

  it('records the credential-minting and identity exclusions', () => {
    const excluded = new Map(excludedCapabilities().map((e) => [e.id, e.reason]));
    expect(excluded.get('virtual:hook-token-mint')).toMatch(/minting/);
    expect(excluded.get('virtual:me-email-change')).toBe(
      'identity change requires web + verification',
    );
    expect(excluded.get('route:api/auth/token/route.ts#POST')).toMatch(/hook token/);
    for (const id of [
      'route:api/auth/password/route.ts#POST',
      'route:api/auth/device/start/route.ts#POST',
      'route:api/auth/device/poll/route.ts#POST',
      'route:metrics/route.ts#GET',
      'action:admin/access-grants/actions.ts#approveAllPending',
    ]) {
      expect(excluded.has(id), id).toBe(true);
    }
  });
});
