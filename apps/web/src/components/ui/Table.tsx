import type { ReactNode } from 'react';
import { cx } from './cx';
import { ScrollX } from './ScrollX';

export type Column = {
  align?: 'left' | 'right';
  label: string;
  /**
   * No-op, kept so existing call sites compile. Headers always use the body
   * face — a mono header over mono figures and prose headers over the rest
   * read as two tables. Body mono belongs on `Cell num`.
   */
  mono?: boolean;
};

/**
 * Table primitive. Wraps itself in an overflow container so a wide table
 * scrolls inside its own card rather than pushing the page sideways, with an
 * edge shadow (`scroll-cue-x`, globals.css) while columns are out of view, and
 * becomes a keyboard-scrollable region (`ScrollX`) while it overflows.
 */
export function Table({
  children,
  columns,
  label,
}: {
  children: ReactNode;
  columns: Column[];
  /** Names the table for assistive tech when no heading does; defaults to its column names. */
  label?: string | undefined;
}) {
  return (
    <ScrollX
      label={
        label ??
        `Table of ${columns
          .map((c) => c.label.toLowerCase())
          .filter(Boolean)
          .join(', ')}`
      }
    >
      {/* Column gutters are imposed by the table rather than by each cell, so
          rows built from bare `<td>`s stay aligned with the header. */}
      <table className="w-full text-sm [&_td]:pr-6 [&_td:last-child]:pr-0 [&_th]:pr-6 [&_th:last-child]:pr-0">
        <thead>
          <tr className="border-b border-border text-xs text-text-3">
            {columns.map((col) => (
              <th
                key={col.label}
                // Explicit rather than inferred. These tables have one header
                // row, so most screen readers guess column scope correctly —
                // but "most, by inference" is a weaker guarantee than saying it,
                // and it costs one attribute on the primitive every table in the
                // app is built from.
                scope="col"
                className={cx(
                  'whitespace-nowrap pb-2',
                  col.align === 'right' ? 'text-right' : 'text-left',
                )}
              >
                {col.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>{children}</tbody>
      </table>
    </ScrollX>
  );
}

/** Body row with the shared hover treatment and hairline separator. */
export function Row({ children }: { children: ReactNode }) {
  return (
    <tr className="border-b border-border-subtle transition-colors last:border-0 hover:bg-surface-2">
      {children}
    </tr>
  );
}

/** Body cell. `num` right-aligns and sets the mono face for tabular figures. */
export function Cell({
  children,
  className,
  colSpan,
  num,
}: {
  /** May be empty — a spacer or action column that renders nothing on a row. */
  children?: ReactNode;
  className?: string;
  /** Span several columns — an empty-state row, or a spanning sub-header. */
  colSpan?: number;
  num?: boolean;
}) {
  return (
    <td colSpan={colSpan} className={cx('py-2', num && 'text-right font-mono', className)}>
      {children}
    </td>
  );
}
