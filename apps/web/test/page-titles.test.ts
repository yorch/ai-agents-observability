import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { paramPart, sessionRef, teamTitle, titlePart } from '../src/lib/page-title';

// Every page used to be titled "ai-agents-observability", so tabs, history, bookmarks and the
// screen-reader route announcement were all the same (WCAG 2.4.2).

const APP = fileURLToPath(new URL('../src/app', import.meta.url));
const pages = readdirSync(APP, { recursive: true, encoding: 'utf8' })
  .filter((p) => p.endsWith('page.tsx'))
  .map((p) => ({ path: relative(APP, join(APP, p)), source: readFileSync(join(APP, p), 'utf8') }));

const STATIC = /export const metadata = \{ title: '([^']+)' \};/;

describe('page titles', () => {
  it('finds the pages', () => {
    expect(pages.length).toBeGreaterThan(50);
  });

  it.each(pages.map((p) => [p.path, p.source]))('%s has its own title', (path, source) => {
    const dynamic = /export (async )?function generateMetadata\(/.test(source);
    expect(STATIC.test(source) || dynamic).toBe(true);
    // A static title on a dynamic route would name every session, skill and team alike.
    expect(dynamic).toBe(path.includes('['));
  });

  it('never repeats a static title', () => {
    const titles = pages.flatMap((p) => STATIC.exec(p.source)?.[1] ?? []);
    expect(titles.filter((t, i) => titles.indexOf(t) !== i)).toEqual([]);
  });

  it('builds dynamic titles from the URL, never from a lookup the viewer may not make', () => {
    for (const { path, source } of pages) {
      const body = /function generateMetadata\([\s\S]*?\n\}\n/.exec(source)?.[0] ?? '';
      expect(body, path).not.toMatch(/prisma|require[A-Z]|currentUser|await get[A-Z]|listT/i);
    }
  });

  it('turns URL segments into readable, bounded text', async () => {
    const params = Promise.resolve({
      id: '80b1f28c-0000-4000-8000-000000000000',
      login: 'bob-engineer',
      pr: ['acme', 'web', '12'],
      slug: 'acme~platform',
    });
    expect(await teamTitle(params, 'Sessions')).toEqual({ title: 'Sessions · acme/platform' });
    expect(await sessionRef(params)).toBe('80b1f28c');
    expect(await paramPart(params, 'login')).toBe('bob-engineer');
    expect(await paramPart(params, 'pr')).toBe('acme/web/12');
    expect(titlePart('code%2Dreview%0A%E2%80%AEx')).toBe('code-review x');
    expect(titlePart('%E0%A4%A')).toBe('%E0%A4%A');
    expect(titlePart('a'.repeat(200))).toHaveLength(60);
  });
});
