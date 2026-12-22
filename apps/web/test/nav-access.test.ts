import { describe, expect, it } from 'vitest';

import { flatten } from '../src/components/shell/CommandPalette';
import { meNav, navGroupsFor, ORG_NAV } from '../src/components/shell/nav-model';
import { homeTeam, railTeams } from '../src/components/shell/rail-teams';

const team = (name: string) => ({ githubSlug: name.toLowerCase(), name });
const hrefs = (groups: ReturnType<typeof navGroupsFor>) =>
  groups.flatMap((g) => g.items.map((i) => i.href));

describe('railTeams', () => {
  it('leaves out teams where the viewer is a plain member', () => {
    expect(railTeams([{ roleInTeam: 'MEMBER', team: team('Alpha') }], [])).toEqual([]);
  });

  it('lists every team the viewer leads, leads before maintainers', () => {
    const teams = railTeams(
      [
        { roleInTeam: 'MAINTAINER', team: team('Alpha') },
        { roleInTeam: 'LEAD', team: team('Zeta') },
        { roleInTeam: 'MEMBER', team: team('Beta') },
        { roleInTeam: 'LEAD', team: team('Gamma') },
      ],
      [],
    );
    expect(teams.map((t) => t.name)).toEqual(['Gamma', 'Zeta', 'Alpha']);
  });

  it('puts an admin’s own team first and does not repeat it', () => {
    const teams = railTeams(
      [{ roleInTeam: 'LEAD', team: team('Zeta') }],
      [team('Alpha'), team('Zeta')],
    );
    expect(teams.map((t) => t.name)).toEqual(['Zeta', 'Alpha']);
  });
});

describe('homeTeam', () => {
  const teams = [team('Gamma'), team('Zeta')];

  it('reopens the last team, and only one the viewer can still open', () => {
    expect(homeTeam(teams, 'zeta')).toBe('zeta');
    expect(homeTeam(teams, 'left-this-one')).toBe('gamma');
    expect(homeTeam(teams, null)).toBe('gamma');
    expect(homeTeam([], 'zeta')).toBeNull();
  });
});

describe('the command palette', () => {
  it('finds the settings tabs, which have no rail row', () => {
    const found = flatten(meNav(false), 'Me').map((c) => c.href);
    expect(found).toContain('/me/settings/tokens');
    expect(found).toContain('/me/settings/audit');
  });
});

describe('navGroupsFor', () => {
  const member = { activeTeam: null, canViewOrg: false, isAdmin: false, showGrants: false };

  it('gives a grant holder on /org/sessions/<id> their own nav, not the org one', () => {
    const links = hrefs(navGroupsFor('org', member));
    expect(links).toContain('/me/sessions');
    expect(links.some((h) => h.startsWith('/org'))).toBe(false);
  });

  it('keeps the org nav for an org viewer', () => {
    expect(navGroupsFor('org', { ...member, canViewOrg: true })).toBe(ORG_NAV);
  });

  it('does not render admin or team links the viewer cannot open', () => {
    for (const scope of ['admin', 'team'] as const) {
      expect(hrefs(navGroupsFor(scope, member)).every((h) => h.startsWith('/me'))).toBe(true);
    }
  });
});
