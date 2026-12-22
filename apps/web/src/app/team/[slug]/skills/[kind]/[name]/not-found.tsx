'use client';

import { usePathname } from 'next/navigation';
import { NotFoundPanel } from '@/components/NotFoundPanel';
import { teamHref, teamSlugFromPathname } from '@/lib/team-path';

export default function TeamSkillNotFound() {
  const slug = teamSlugFromPathname(usePathname());
  return (
    <NotFoundPanel
      title="Skill not found"
      back={
        slug
          ? { href: teamHref(slug, 'skills'), label: 'Back to skills' }
          : { href: '/me', label: 'Back to My agents' }
      }
    >
      Nobody who shares sessions with this team used a skill or command of this name in the period.
    </NotFoundPanel>
  );
}
