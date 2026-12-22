'use client';

import { usePathname } from 'next/navigation';
import { NotFoundPanel } from '@/components/NotFoundPanel';
import { teamHref, teamSlugFromPathname } from '@/lib/team-path';

export default function TeamSessionNotFound() {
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
      This session does not exist, belongs to someone outside the team, or its owner does not share
      sessions with the team.
    </NotFoundPanel>
  );
}
