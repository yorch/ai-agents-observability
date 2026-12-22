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
  const sub = `vs previous ${days} days`;
  return (
    <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
      <Stat
        label="Sessions"
        value={thisWeek.sessionCount.toString()}
        delta={delta(thisWeek.sessionCount, lastWeek.sessionCount)}
        sub={sub}
      />
      <Stat
        label="Cost"
        value={fmtUsd(thisWeek.totalCostUsd)}
        delta={delta(thisWeek.totalCostUsd, lastWeek.totalCostUsd)}
        deltaInverted
        sub={sub}
      />
      <Stat
        label="Hours"
        value={thisWeek.totalHours.toFixed(1)}
        delta={delta(thisWeek.totalHours, lastWeek.totalHours)}
        sub={`session time, ${sub}`}
      />
      <Stat
        label="Repos"
        value={thisWeek.repoCount.toString()}
        delta={delta(thisWeek.repoCount, lastWeek.repoCount)}
        sub={sub}
      />
    </div>
  );
}
