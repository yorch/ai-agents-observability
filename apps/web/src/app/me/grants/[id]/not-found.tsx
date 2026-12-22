import { NotFoundPanel } from '@/components/NotFoundPanel';

export default function GrantNotFound() {
  return (
    <NotFoundPanel
      title="No such access"
      back={{ href: '/me/grants', label: 'See your current access' }}
    >
      This access has ended, was never approved, or is not yours.
    </NotFoundPanel>
  );
}
