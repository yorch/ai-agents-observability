import Link from 'next/link';
import { buttonClasses } from '@/components/ui';

export default function TeamNotFound() {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="text-4xl font-semibold text-text-3">404</p>
      <h1 className="mt-3 text-lg font-medium">Team not found</h1>
      <p className="mt-1 text-sm text-text-2">
        This team doesn't exist or you don't have access to it.
      </p>
      <Link href="/me" className={buttonClasses('secondary', 'md', 'mt-6')}>
        Back to My agents
      </Link>
    </div>
  );
}
