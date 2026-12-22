import { NotFoundPanel } from '@/components/NotFoundPanel';

export default function TeamNotFound() {
  return (
    <NotFoundPanel title="Page not found" back={{ href: '/me', label: 'Back to My agents' }}>
      There is no such team or team page, or you do not lead this team.
    </NotFoundPanel>
  );
}
