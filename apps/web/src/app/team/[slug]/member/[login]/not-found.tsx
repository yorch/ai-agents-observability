'use client';

import { usePathname } from 'next/navigation';
import { NotFoundPanel } from '@/components/NotFoundPanel';
import { teamHref, teamSlugFromPathname } from '@/lib/team-path';

export default function TeamMemberNotFound() {
  const slug = teamSlugFromPathname(usePathname());
  return (
    <NotFoundPanel
      title="Member not found"
      back={
        slug
          ? { href: teamHref(slug, 'roster'), label: 'Back to the roster' }
          : { href: '/me', label: 'Back to My agents' }
      }
    >
      Nobody in this team matches this address, they do not share their sessions with the team, or
      you do not lead this team.
    </NotFoundPanel>
  );
}
