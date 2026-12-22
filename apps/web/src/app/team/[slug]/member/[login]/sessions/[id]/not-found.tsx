'use client';

import { usePathname } from 'next/navigation';
import { NotFoundPanel } from '@/components/NotFoundPanel';
import { teamHref, teamSlugFromPathname } from '@/lib/team-path';

export default function TeamMemberSessionNotFound() {
  const slug = teamSlugFromPathname(usePathname());
  return (
    <NotFoundPanel
      title="Session not found"
      back={
        slug
          ? { href: teamHref(slug, 'sessions'), label: "Back to the team's sessions" }
          : { href: '/me', label: 'Back to My agents' }
      }
    >
      This member has no such session, they do not share their sessions with the team, or you do not
      lead this team.
    </NotFoundPanel>
  );
}
