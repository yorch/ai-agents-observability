import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import {
  switchTeamHref,
  teamApiHref,
  teamHref,
  teamSlugFromParam,
  teamSlugFromPathname,
} from '../src/lib/team-path';

describe('team slugs in URLs', () => {
  it('keeps an `org/team` slug in one path segment', () => {
    expect(teamHref('acme/platform')).toBe('/team/acme~platform');
    expect(teamHref('acme/platform', 'member', 'a b')).toBe('/team/acme~platform/member/a%20b');
    expect(teamApiHref('acme/platform', 'report')).toBe('/api/team/acme~platform/report');
    expect(teamHref('flat')).toBe('/team/flat');
  });

  it.each(['acme/platform', 'flat', 'a%b/c d', 'über/team'])('round-trips %s', (slug) => {
    const segment = teamHref(slug).split('/')[2] as string;
    expect(teamHref(slug).split('/')).toHaveLength(3);
    expect(teamSlugFromParam(segment)).toBe(slug);
    expect(teamSlugFromPathname(teamHref(slug, 'roster'))).toBe(slug);
  });

  it('accepts an encoded slash, and a malformed param without throwing', () => {
    expect(teamSlugFromParam('acme%2Fplatform')).toBe('acme/platform');
    expect(teamSlugFromParam('%E0%A4%A')).toBe('%E0%A4%A');
    expect(teamSlugFromPathname('/me/sessions')).toBeNull();
  });
});

describe('switching team', () => {
  it('keeps the section and the period', () => {
    expect(switchTeamHref('acme/web', '/team/acme~platform/tools', '?range=90')).toBe(
      '/team/acme~web/tools?range=90',
    );
    expect(switchTeamHref('acme/web', '/team/acme~platform', '')).toBe('/team/acme~web');
    expect(
      switchTeamHref(
        'acme/web',
        '/team/acme~platform/trends',
        '?from=2026-12-01&to=2026-12-09&tz=Asia%2FTokyo&repo=acme%2Fapi&page=3',
      ),
    ).toBe('/team/acme~web/trends?from=2026-12-01&to=2026-12-09&tz=Asia%2FTokyo');
  });

  it('goes back to the list from a page about one row of the old team', () => {
    expect(switchTeamHref('b', '/team/a/sessions/80b1f28c', '')).toBe('/team/b/sessions');
    expect(switchTeamHref('b', '/team/a/member/ana/sessions/1/transcript', '')).toBe(
      '/team/b/roster',
    );
    expect(switchTeamHref('b', '/team/a/skills/slash/review', '?range=7')).toBe(
      '/team/b/skills?range=7',
    );
  });
});

describe('every team link and page goes through the helper', () => {
  const src = fileURLToPath(new URL('../src', import.meta.url));
  const files = readdirSync(src, { encoding: 'utf8', recursive: true })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => join(src, f));

  it('no link is built by hand', () => {
    const offenders = files.filter(
      (f) => !f.endsWith('team-path.ts') && /\/team\/\$\{/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders.map((f) => relative(src, f))).toEqual([]);
  });

  it('every page and route under team/[slug] decodes its params', () => {
    const inTeam = files.filter((f) => /team\/\[slug\]\/(.*\/)?(page|route)\.tsx?$/.test(f));
    expect(inTeam.length).toBeGreaterThan(15);
    const offenders = inTeam.filter(
      (f) => !/pageParams\(params\)|teamSlugFromParam\(/.test(readFileSync(f, 'utf8')),
    );
    expect(offenders.map((f) => relative(src, f))).toEqual([]);
  });
});
