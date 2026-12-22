import { SparkleIcon } from '@/components/icons';
import { Card, CardEmpty } from '@/components/ui';
import type { FrictionSources } from '@/lib/effectiveness-queries';

// Order, label, color, and one-line meaning for each friction driver. The keys
// match FrictionSources; the values are the mean weighted contribution to friction.
const DRIVERS: { color: string; desc: string; key: keyof FrictionSources; label: string }[] = [
  { color: 'bg-series-1', desc: 'permission prompts denied', key: 'denial', label: 'Denials' },
  { color: 'bg-series-2', desc: 'tool calls that errored', key: 'error', label: 'Tool errors' },
  {
    color: 'bg-series-3',
    desc: 'sessions interrupted mid-task',
    key: 'interrupt',
    label: 'Interrupts',
  },
  {
    color: 'bg-series-4',
    desc: 'sessions abandoned within a minute',
    key: 'abandonment',
    label: 'Early abandonment',
  },
];

export function FrictionSourcesChart({
  scoredSessionCount,
  sources,
}: {
  scoredSessionCount: number;
  sources: FrictionSources;
}) {
  const total = DRIVERS.reduce((sum, d) => sum + sources[d.key], 0);

  return (
    <Card
      title="Friction sources"
      caption={`What your friction comes from, over ${scoredSessionCount} scored session${scoredSessionCount === 1 ? '' : 's'}.`}
    >
      {scoredSessionCount === 0 ? (
        <CardEmpty>No scored sessions in this period.</CardEmpty>
      ) : total === 0 ? (
        <p className="inline-flex items-center gap-1.5 text-sm text-text-2">
          No friction: nothing failed, was refused or was interrupted.
          <SparkleIcon className="text-good" />
        </p>
      ) : (
        <>
          <div className="mb-4 flex h-3 w-full overflow-hidden rounded-full bg-surface-2">
            {DRIVERS.map((d) =>
              sources[d.key] > 0 ? (
                <div
                  key={d.key}
                  className={d.color}
                  style={{ width: `${(sources[d.key] / total) * 100}%` }}
                  title={`${d.label}: ${Math.round((sources[d.key] / total) * 100)}%`}
                />
              ) : null,
            )}
          </div>
          <ul className="space-y-1.5 text-xs">
            {DRIVERS.map((d) => (
              <li key={d.key} className="flex items-center justify-between">
                <span className="flex items-center gap-2 text-text">
                  <span className={`inline-block h-2 w-2 rounded-full ${d.color}`} />
                  {d.label}
                  <span className="text-text-3">{d.desc}</span>
                </span>
                <span className="text-text-2">{Math.round((sources[d.key] / total) * 100)}%</span>
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
