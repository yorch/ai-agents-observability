import { HeldRows } from '@/components/team-org/HiddenGroups';
import { Card, CardEmpty, ShareBar } from '@/components/ui';
import { type Held, held } from '@/lib/small-groups';
import { shapeBg } from './shape';

const SHAPE_DESC: Record<string, string> = {
  debugging: 'heavy execution, retries',
  exploratory: 'heavy reading, few edits',
  'focused-edit': 'concentrated edits',
  minimal: 'too few events to classify',
  'multi-tool': 'broad tool spread',
  planning: 'mostly conversation',
};

export function ShapeDistributionChart({
  histogram,
  shapes,
}: {
  histogram: Record<string, number>;
  /** The labels of `histogram` when some may have been left out of it. */
  shapes?: Held<string>;
}) {
  const entries = Object.entries(histogram).sort((a, b) => b[1] - a[1]);
  const rows = held(entries, shapes?.hidden);
  const total = entries.reduce((sum, [, count]) => sum + count, 0);

  return (
    <Card
      title="Session shapes"
      contentClassName="space-y-3"
      caption="What kind of work each session looked like, from the tools it used."
    >
      <HeldRows
        empty={<CardEmpty>No classified sessions in this period.</CardEmpty>}
        noun="shape"
        rows={rows}
      >
        {() => (
          <>
            <div className="mb-4">
              <ShareBar
                total={total}
                segments={entries.map(([label, count]) => ({
                  className: shapeBg(label),
                  key: label,
                  label: `${label}: ${count}`,
                  value: count,
                }))}
              />
            </div>
            <ul className="space-y-1.5 text-xs">
              {entries.map(([label, count]) => (
                <li key={label} className="flex items-center justify-between">
                  <span className="flex items-center gap-2 text-text">
                    <span className={`inline-block h-2 w-2 rounded-full ${shapeBg(label)}`} />
                    {label}
                    <span className="text-text-3">{SHAPE_DESC[label] ?? ''}</span>
                  </span>
                  <span className="text-text-2">
                    {count.toLocaleString()}
                    {/* A share of what is shown is not a share of the sessions. */}
                    {!shapes?.hidden && ` · ${Math.round((count / total) * 100)}%`}
                  </span>
                </li>
              ))}
            </ul>
          </>
        )}
      </HeldRows>
    </Card>
  );
}
