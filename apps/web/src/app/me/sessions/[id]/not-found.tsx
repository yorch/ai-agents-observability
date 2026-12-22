import { NotFoundPanel } from '@/components/NotFoundPanel';

export default function OwnSessionNotFound() {
  return (
    <NotFoundPanel
      title="Session not found"
      back={{ href: '/me/sessions', label: 'Back to your sessions' }}
    >
      You have no session with this address. If a colleague sent you the link, ask them to use Share
      on the session and send you the link shown there.
    </NotFoundPanel>
  );
}
