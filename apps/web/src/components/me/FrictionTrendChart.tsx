import { AreaLine, Card } from '@/components/ui';
import { fmtDayShort } from '@/lib/fmt';
import { FrictionMethod } from './FrictionMethod';

type Point = { date: string; frictionScore: number };

// Minimum scored sessions before we show a trend (DESIGN_DOC §10.6 — don't
// present a signal from too little data).
const MIN_SCORED = 3;

const day = (date: string | undefined) => (date ? fmtDayShort(new Date(date)) : '');

export function FrictionTrendChart({
  points,
  scoredSessionCount,
}: {
  points: Point[];
  scoredSessionCount: number;
}) {
  const enough = scoredSessionCount >= MIN_SCORED && points.length > 0;

  return (
    <Card
      title="Friction over time"
      caption="How often sessions got stuck, average per day. 0 is smooth, 1 is stuck."
    >
      {enough ? (
        <AreaLine
          ariaLabel="Average friction score per day"
          points={points.map((p) => p.frictionScore)}
          pointLabels={points.map((p) => day(p.date))}
          startLabel={day(points[0]?.date)}
          midLabel="Day (UTC)"
          endLabel={day(points[points.length - 1]?.date)}
        />
      ) : (
        <p className="text-sm text-text-3">
          Not enough data yet. This needs at least {MIN_SCORED} scored sessions in the period.
        </p>
      )}
      <FrictionMethod />
    </Card>
  );
}
