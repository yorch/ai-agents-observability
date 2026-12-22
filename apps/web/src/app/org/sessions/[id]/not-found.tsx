import { NotFoundPanel } from '@/components/NotFoundPanel';

export default function OrgSessionNotFound() {
  return (
    <NotFoundPanel
      title="Session not found"
      back={{ href: '/me/grants', label: 'See what is shared with you' }}
    >
      This session does not exist, or you cannot open it. If someone shared it with you, the access
      may have ended: ask them to share it again.
    </NotFoundPanel>
  );
}
