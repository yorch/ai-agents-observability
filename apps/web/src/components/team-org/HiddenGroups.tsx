import type { ReactNode } from 'react';
import { EmptyState, Stat } from '@/components/ui';
import {
  type Held,
  type HiddenGroups,
  hiddenNote,
  pluralOf,
  shownRows,
  VIEW_HIDDEN,
} from '@/lib/small-groups';
import { PageHeader } from './PageHeader';

/** Says that rows were left out of a list, in place of them. Nothing when none were. */
export function HiddenNote({ noun, rows }: { noun: string; rows: { hidden?: HiddenGroups } }) {
  const note = hiddenNote(rows.hidden, noun);
  return note ? <p className="text-xs text-text-3">{note}</p> : null;
}

/**
 * A list some rows of which may be hidden: the note, then the rows. `empty` ("No tool calls
 * in this period.") only shows when it is true, that is when nothing was hidden either.
 */
export function HeldRows<T>({
  children,
  empty,
  noun,
  rows,
}: {
  children: (shown: T[]) => ReactNode;
  empty: ReactNode;
  noun: string;
  rows: Held<T>;
}) {
  const shown = shownRows(rows);
  return (
    <>
      <HiddenNote noun={noun} rows={rows} />
      {shown.length > 0 ? children(shown) : rows.hidden ? null : empty}
    </>
  );
}

/**
 * A number worked out from a list some rows of which may be hidden. With all of them hidden
 * it is not known, and with some hidden it is not the total, so it says so.
 */
export function HeldStat<T>({
  accent,
  label,
  note,
  noun,
  rows,
  sub,
  value,
}: {
  accent?: ((shown: T[]) => 'crit' | 'good' | 'warn' | undefined) | undefined;
  label: string;
  note?: string;
  noun: string;
  rows: Held<T>;
  sub?: string;
  value: (shown: T[]) => string;
}) {
  const shown = shownRows(rows);
  if (rows.hidden && shown.length === 0) {
    return <Stat label={label} sub="to protect individuals" value="Hidden" />;
  }
  const without = rows.hidden ? `without hidden ${pluralOf(noun)}` : undefined;
  return (
    <Stat
      accent={accent?.(shown)}
      label={label}
      {...(note && { note })}
      sub={[sub, without].filter(Boolean).join(', ')}
      value={value(shown)}
    />
  );
}

/** An org page whose totals are about too few developers for this reader. */
export function HiddenOrgView({
  range,
  reason = VIEW_HIDDEN,
  title,
}: {
  range: 7 | 30 | 90;
  reason?: string;
  title: string;
}) {
  return (
    <div className="space-y-6">
      <PageHeader breadcrumb="Org" range={range} title={title} />
      <EmptyState>{reason}</EmptyState>
    </div>
  );
}
