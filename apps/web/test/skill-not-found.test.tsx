import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import OrgSkillNotFound from '../src/app/org/skills/[kind]/[name]/not-found';
import TeamSkillNotFound from '../src/app/team/[slug]/skills/[kind]/[name]/not-found';

vi.mock('next/navigation', () => ({ usePathname: () => '/team/acme~web/skills/skill/nope' }));

describe('an unknown skill', () => {
  it('is a missing skill, not a team the reader may not lead', () => {
    const team = renderToStaticMarkup(<TeamSkillNotFound />);
    expect(team).toContain('Skill not found');
    expect(team).not.toMatch(/lead this team|no such team/);
    expect(team).toContain('href="/team/acme~web/skills"');
  });

  it('leads back to the skills of the org', () => {
    expect(renderToStaticMarkup(<OrgSkillNotFound />)).toContain('href="/org/skills"');
  });
});
