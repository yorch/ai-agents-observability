import { EmptyState } from '@/components/ui';
import { type HiddenGroups, hiddenNote, VIEW_HIDDEN } from '@/lib/small-groups';
import { PageHeader } from './PageHeader';

/** Says that rows were left out of a list, in place of them. Nothing when none were. */
export function HiddenNote({ noun, rows }: { noun: string; rows: { hidden?: HiddenGroups } }) {
  const note = hiddenNote(rows.hidden, noun);
  return note ? <p className="text-xs text-text-3">{note}</p> : null;
}

/** An org page whose totals are about too few developers for this reader. */
export function HiddenOrgView({ range, title }: { range: 7 | 30 | 90; title: string }) {
  return (
    <div className="space-y-6">
      <PageHeader breadcrumb="Org" range={range} title={title} />
      <EmptyState>{VIEW_HIDDEN}</EmptyState>
    </div>
  );
}
