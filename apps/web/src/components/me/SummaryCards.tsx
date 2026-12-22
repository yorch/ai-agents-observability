import { Stat } from '@/components/ui';
import { fmtUsd } from '@/lib/fmt';
import type { UsageSummary } from '@/lib/me-queries';

/** Fractional change, guarding the divide-by-zero when the prior period is empty. */
function delta(current: number, previous: number): number | null {
  return previous === 0 ? null : (current - previous) / previous;
}

export function SummaryCards({
  days,
  thisWeek,
  lastWeek,
}: {
  days: number;
  thisWeek: UsageSummary;
  lastWeek: UsageSummary;
}) {
  // The label of a change, so only under one: with nothing to compare there is no change.
  const versus = `vs previous ${days} days`;
  const change = (current: number, previous: number) => {
    const value = delta(current, previous);
    return value === null ? {} : { delta: value, sub: versus };
  };
  const hours = change(thisWeek.totalHours, lastWeek.totalHours);
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
      <Stat
        label="Sessions"
        value={thisWeek.sessionCount.toString()}
        {...change(thisWeek.sessionCount, lastWeek.sessionCount)}
      />
      <Stat
        label="Cost"
        value={fmtUsd(thisWeek.totalCostUsd)}
        {...change(thisWeek.totalCostUsd, lastWeek.totalCostUsd)}
        deltaInverted
      />
      <Stat
        label="Hours"
        value={thisWeek.totalHours.toFixed(1)}
        {...hours}
        sub={hours.sub ? `session time, ${hours.sub}` : 'session time'}
      />
      <Stat
        label="Repos"
        value={thisWeek.repoCount.toString()}
        {...change(thisWeek.repoCount, lastWeek.repoCount)}
      />
    </div>
  );
}
