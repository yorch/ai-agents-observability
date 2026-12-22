import { AreaLine, Card, CardEmpty } from '@/components/ui';
import type { FrictionTrendBucket } from '@/lib/effectiveness-queries';
import { fmtDayShort, fmtFriction } from '@/lib/fmt';

const day = (date: string | undefined) => (date ? fmtDayShort(new Date(date)) : '');

// Weekly median-friction trend for a cohort (team or org). Buckets are already
// small-n suppressed by the query; if nothing survives we show an empty state.
export function CohortFrictionTrendChart({
  points,
  title,
}: {
  points: FrictionTrendBucket[];
  title: string;
}) {
  return (
    <Card
      title={title}
      caption="How often sessions got stuck, median per week. 0 is smooth, 1 is stuck."
    >
      {points.length === 0 ? (
        <CardEmpty>
          Too few scored sessions per week. A trend from so few could point to one person.
        </CardEmpty>
      ) : (
        <AreaLine
          ariaLabel="Weekly median friction score"
          points={points.map((p) => p.median)}
          pointLabels={points.map((p) => `Week of ${day(p.weekStart)}`)}
          startLabel={day(points[0]?.weekStart)}
          midLabel={`Week starting (UTC) · latest ${fmtFriction(points[points.length - 1]?.median ?? 0)}`}
          endLabel={day(points[points.length - 1]?.weekStart)}
        />
      )}
    </Card>
  );
}
