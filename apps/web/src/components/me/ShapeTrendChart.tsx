import { Card, CardEmpty, cx } from '@/components/ui';
import type { WeeklyShapeBucket } from '@/lib/cohort-queries';
import { fmtDayShort } from '@/lib/fmt';
import { shapeBg } from './shape';

const BAR_HEIGHT_PX = 96;
const MIN_WEEKS_WITH_DATA = 2;

// Per-user weekly session-shape mix — one 100%-stacked bar per week, segments
// sized by that week's proportion of each shape. Server component (pure
// render); the query already scopes to the current user.
export function ShapeTrendChart({ buckets }: { buckets: WeeklyShapeBucket[] }) {
  const weeksWithData = buckets.filter((b) =>
    Object.values(b.shapeCounts).some((count) => count > 0),
  );
  const shapesPresent = [...new Set(weeksWithData.flatMap((b) => Object.keys(b.shapeCounts)))].sort(
    (a, b) => (a < b ? -1 : 1),
  );

  return (
    <Card
      title="Shape mix by week"
      caption="Share of each session shape per week. More focused-edit sessions over time usually means you know the codebase better."
    >
      {weeksWithData.length < MIN_WEEKS_WITH_DATA ? (
        <CardEmpty>Not enough history yet.</CardEmpty>
      ) : (
        <>
          <div className="flex items-end gap-1 px-3">
            {weeksWithData.map((bucket, i) => {
              const total = Object.values(bucket.shapeCounts).reduce((sum, c) => sum + c, 0);
              const label = fmtDayShort(new Date(bucket.weekStart));
              return (
                <div
                  key={bucket.weekStart}
                  className="flex min-w-0 flex-1 flex-col items-center gap-1"
                >
                  {/* The week's total used to live only in a `title`, which this
                      app treats as a bug — hover-only data is unreachable by
                      keyboard and by touch. It is rendered under the bar now. */}
                  <div
                    className="flex w-full flex-col-reverse overflow-hidden rounded-sm"
                    style={{ height: BAR_HEIGHT_PX }}
                    aria-label={`${label}: ${total} session${total === 1 ? '' : 's'}`}
                    role="img"
                  >
                    {shapesPresent.map((shape) => {
                      const count = bucket.shapeCounts[shape] ?? 0;
                      if (count === 0) {
                        return null;
                      }
                      return (
                        <div
                          key={shape}
                          className={shapeBg(shape)}
                          style={{ height: `${(count / total) * 100}%` }}
                        />
                      );
                    })}
                  </div>
                  <span className="text-[10px] text-text-3">{total}</span>
                  <span
                    className={cx(
                      'h-3 w-0 whitespace-nowrap text-[10px] leading-3 text-text-3',
                      // Twelve weekly labels do not fit a phone or a half-width card.
                      'flex justify-center',
                      i % 2 === 1 && weeksWithData.length > 6 && 'invisible',
                      i % 4 !== 0 && weeksWithData.length > 6 && 'max-sm:invisible',
                    )}
                  >
                    {label}
                  </span>
                </div>
              );
            })}
          </div>
          <p className="mt-1 text-center text-[10px] text-text-3">
            Sessions in the week, and the week's Monday
          </p>
          <ul className="mt-3 flex flex-wrap gap-x-3 gap-y-1 text-[10px]">
            {shapesPresent.map((shape) => (
              <li key={shape} className="flex items-center gap-1.5 text-text-2">
                <span className={`inline-block h-2 w-2 rounded-full ${shapeBg(shape)}`} />
                {shape}
              </li>
            ))}
          </ul>
        </>
      )}
    </Card>
  );
}
