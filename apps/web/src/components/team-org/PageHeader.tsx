import { PageHeader as BasePageHeader } from '@/components/ui';
import { DateRangePicker } from './DateRangePicker';

type PageHeaderProps = {
  breadcrumb?: string;
  /** What the page is about, in one line. Period and population are added after it. */
  description?: string;
  /** Whose activity the numbers cover. Org pages default to everyone who shares with the org. */
  population?: string | undefined;
  range?: 7 | 30 | 90;
  title: string;
};

export const ORG_POPULATION = 'developers who share activity with the org';

/** Whose activity a team page covers, e.g. "4 of 6 members (those who share)". */
export function teamPopulation(shown: number, total: number): string {
  return shown === total
    ? `all ${total} members`
    : `${shown} of ${total} members (those who share)`;
}

/**
 * Team/org page header: the `ui` primitive with this section's range picker in
 * its action slot. It also states the period and the population, so that no
 * number on these pages stands without them.
 */
export function PageHeader({ breadcrumb, description, population, range, title }: PageHeaderProps) {
  const who = population ?? (breadcrumb === 'Org' ? ORG_POPULATION : undefined);
  const line = [
    description,
    range !== undefined ? `Last ${range} days` : null,
    range !== undefined ? who : null,
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <BasePageHeader
      title={title}
      {...(breadcrumb ? { breadcrumb } : {})}
      {...(line ? { description: line } : {})}
      {...(range !== undefined ? { action: <DateRangePicker range={range} /> } : {})}
    />
  );
}
