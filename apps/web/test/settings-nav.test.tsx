import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

let currentPath = '/me/settings/profile';
vi.mock('next/navigation', () => ({ usePathname: () => currentPath }));
vi.mock('next/link', () => ({
  default: (props: { href: string; children?: unknown; [k: string]: unknown }) => {
    const { href, children, ...rest } = props;
    return createElement('a', { href, ...rest }, children as never);
  },
}));

import { SettingsNav } from '../src/components/me/SettingsNav';
import { SETTINGS_NAV_ITEMS } from '../src/components/shell/nav-model';

const APP = join(import.meta.dirname, '../src/app');

describe('SettingsNav', () => {
  it('lists Profile, Privacy, Tokens, Connections, Audit log in that order', () => {
    expect(SETTINGS_NAV_ITEMS.map((i) => i.label)).toEqual([
      'Profile',
      'Privacy',
      'Tokens',
      'Connections',
      'Audit log',
    ]);
  });

  it('links the MCP connections page', () => {
    const item = SETTINGS_NAV_ITEMS.find((i) => i.label === 'Connections');
    expect(item?.href).toBe('/me/settings/connections');
  });

  it('every item points at a route that exists', () => {
    for (const { href } of SETTINGS_NAV_ITEMS) {
      expect(existsSync(join(APP, href, 'page.tsx')), href).toBe(true);
    }
  });

  it('renders a Connections link and marks it current on its own page only', () => {
    currentPath = '/me/settings/connections';
    const html = renderToStaticMarkup(createElement(SettingsNav));
    expect(html).toContain('href="/me/settings/connections"');
    expect(html).toContain('Connections');
    const current = [...html.matchAll(/<a [^>]*aria-current="page"[^>]*href="([^"]+)"/g)];
    const currentHrefs = [...html.matchAll(/<a ([^>]*)>/g)]
      .filter((m) => (m[1] ?? '').includes('aria-current="page"'))
      .map((m) => /href="([^"]+)"/.exec(m[1] ?? '')?.[1]);
    expect(currentHrefs).toEqual(['/me/settings/connections']);
    void current;
  });
});
