import type { ReactNode } from 'react';
import { ButtonLink } from '@/components/ui/Button';

/** A 404 that says what is missing and leads back to where the reader can pick another. */
export function NotFoundPanel({
  back,
  children,
  title,
}: {
  back: { href: string; label: string };
  children: ReactNode;
  title: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-24 text-center">
      <p className="text-4xl font-semibold text-text-3">404</p>
      <h1 className="mt-3 text-lg font-medium text-text">{title}</h1>
      <p className="mt-1 max-w-md text-sm text-text-2">{children}</p>
      <div className="mt-6">
        <ButtonLink variant="secondary" href={back.href}>
          {back.label}
        </ButtonLink>
      </div>
    </div>
  );
}
