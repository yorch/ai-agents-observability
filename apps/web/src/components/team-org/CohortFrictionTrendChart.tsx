import { AreaLine, Card, CardEmpty } from '@/components/ui';
import type { FrictionTrendBucket } from '@/lib/effectiveness-queries';
import { fmtDayShort, fmtFriction } from '@/lib/fmt';
import type { Held } from '@/lib/small-groups';
import { HeldRows } from './HiddenGroups';

const day = (date: string | undefined) => (date ? fmtDayShort(new Date(date)) : '');

// Weekly median-friction trend for a cohort (team or org). Buckets are already
// small-n suppressed by the query; if nothing survives we show an empty state.
export function CohortFrictionTrendChart({
  points,
  title,
}: {
  points: Held<FrictionTrendBucket>;
  title: string;
}) {
  return (
    <Card
      title={title}
      contentClassName="space-y-3"
      caption="How often sessions got stuck, median per week. 0 is smooth, 1 is stuck."
    >
      <HeldRows
        empty={
          <CardEmpty>
            Too few scored sessions per week. A trend from so few could point to one person.
          </CardEmpty>
        }
        noun="week"
        rows={points}
      >
        {(shown) => (
          <AreaLine
            ariaLabel="Weekly median friction score"
            points={shown.map((p) => p.median)}
            pointLabels={shown.map((p) => `Week of ${day(p.weekStart)}`)}
            startLabel={day(shown[0]?.weekStart)}
            midLabel={`Week starting (UTC) · latest ${fmtFriction(shown[shown.length - 1]?.median ?? 0)}`}
            endLabel={day(shown[shown.length - 1]?.weekStart)}
          />
        )}
      </HeldRows>
    </Card>
  );
}
