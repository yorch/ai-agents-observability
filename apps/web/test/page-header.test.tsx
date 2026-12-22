import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  usePathname: () => '/org/tools',
  useRouter: () => ({ push: () => {} }),
  useSearchParams: () => new URLSearchParams(),
}));

import { OversightPanel } from '../src/components/me/OversightPanel';
import { PageHeader, teamPopulation } from '../src/components/team-org/PageHeader';
import { held } from '../src/lib/small-groups';

describe('a page says what its numbers cover', () => {
  it('names the period and, on org pages, who is counted', () => {
    const html = renderToStaticMarkup(<PageHeader breadcrumb="Org" range={90} title="Tools" />);
    expect(html).toContain('Last 90 days · developers who share activity with the org');
  });

  it('says so when a team page leaves members out', () => {
    expect(teamPopulation(4, 6)).toBe('4 of 6 members (those who share)');
    expect(teamPopulation(6, 6)).toBe('all 6 members');
  });

  it('accounts for the sessions that reported no permission mode', () => {
    const html = renderToStaticMarkup(
      <OversightPanel
        data={{
          avgResponseMs: 0,
          denyRate: 0,
          interruptCount: 1,
          lowOversightShare: 0,
          modeMix: held([{ count: 3, mode: 'normal' }]),
          notificationCount: 0,
          permissionDenyCount: 0,
          permissionPromptCount: 1,
          responseSampleCount: 1,
          rubberStamp: false,
          toolCallCount: 0,
          totalSessions: 5,
        }}
        scope="team"
      />,
    );
    expect(html).toContain('default (3)');
    expect(html).toContain('not reported (2)');
    expect(html).toContain('average over 1 permission prompt<');
  });
});
