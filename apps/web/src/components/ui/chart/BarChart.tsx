import { cx } from '../cx';
import { ChartHover } from './ChartHover';
import { Legend } from './Legend';
import { axisTicks, labelStep, niceMax, seriesBg } from './scale';

export type BarDatum = {
  label: string;
  /** Replaces the tooltip value, for a bar that stands for more than its height. */
  tip?: string | undefined;
  values: number[];
};

/** Longest category label printed on the axis; the rest is in the tip and the table. */
const MAX_LABEL_CHARS = 18;

/**
 * Vertical bars over a categorical axis — one series or several, stacked.
 *
 * Laid out in HTML rather than SVG: a scaled SVG would blow its type up with
 * the container (a 560-unit viewBox in a 900px card renders 9px labels at 15px)
 * and clip the top tick. Here the plot has a fixed pixel height, the bars take
 * percentage heights, and every label is real text at its real size.
 *
 * Server-rendered — interactivity comes from the ChartHover wrapper reading
 * `data-tip` off each mark.
 */
export function BarChart({
  axisFormat,
  data,
  format,
  integer = false,
  series,
  seriesClass,
  xTitle,
  yTitle,
}: {
  /** Formats the y ticks when `format` is too long or too coarse for them. */
  axisFormat?: ((v: number) => string) | undefined;
  data: BarDatum[];
  /** Formats the tooltip value, and the y ticks unless `axisFormat` is given. */
  format: (v: number) => string;
  /**
   * The measure is a count, so every tick must land on a whole number — a
   * "0.25 sessions" gridline is not a value the data can take.
   */
  integer?: boolean;
  /** Series names in fixed assignment order; length drives the stack depth. */
  series: string[];
  /** Fill classes per series, for a series that is a state rather than an entity. */
  seriesClass?: string[] | undefined;
  /** What one bar stands for: "Day (UTC)", "Turn". */
  xTitle: string;
  /** What the height measures, with its unit: "Cost (USD)". */
  yTitle: string;
}) {
  if (data.length === 0) {
    return <p className="py-8 text-center text-sm text-text-3">No data in this period.</p>;
  }

  const totals = data.map((d) => d.values.reduce((a, b) => a + b, 0));
  const nice = niceMax(Math.max(...totals));
  // Four steps, so a whole-number axis needs a top that divides by four.
  const top = integer ? Math.max(4, Math.ceil(nice / 4) * 4) : nice;
  const ticks = axisTicks(top).reverse();
  // Labels are thinned to fit rather than shrunk or truncated, and the room
  // depends on the card, not the window: a half-width card at 1440px is narrower
  // than a full one at 1024px. Container queries pick between three densities, so
  // the chart needs no client-side measuring.
  const longest = Math.min(MAX_LABEL_CHARS, Math.max(...data.map((d) => d.label.length)));
  const step = {
    // `@sm` and `@2xl`: 24rem and 42rem.
    mid: labelStep(data.length, longest, 384),
    narrow: labelStep(data.length, longest, 220),
    wide: labelStep(data.length, longest, 672),
  };
  const lastIndex = data.length - 1;
  // A single measure is the page's signature colour, as every other
  // single-measure mark in the app is; series hues are for telling entities
  // apart, and there is only one here.
  const single = series.length <= 1;

  return (
    <>
      <ChartHover>
        <p className="mb-3 text-[10px] text-text-3">{yTitle}</p>
        <div className="flex gap-2">
          {/* Y axis. Each label is positioned at the same percentage as its
              gridline rather than distributed, so the two always agree. */}
          <div className="relative h-44 w-11 shrink-0">
            {ticks.map((t) => (
              <span
                key={t}
                className="absolute right-0 -translate-y-1/2 font-mono text-[10px] text-text-3"
                style={{ top: `${(1 - t / top) * 100}%` }}
              >
                {(axisFormat ?? format)(t)}
              </span>
            ))}
          </div>

          <div className="@container min-w-0 flex-1">
            <div className="relative h-44">
              {/* Gridlines sit behind the bars and stay recessive. */}
              {ticks.map((t) => (
                <span
                  key={t}
                  className="absolute inset-x-0 border-t border-grid"
                  style={{ top: `${(1 - t / top) * 100}%` }}
                />
              ))}

              <div className="absolute inset-0 flex items-end">
                {data.map((d, i) => {
                  const total = totals[i] ?? 0;
                  return (
                    // One full-width slot per period keeps bars aligned with their
                    // axis labels; the bar inside is capped so a short series
                    // draws bars rather than slabs.
                    <div
                      key={`${d.label}-${i}`}
                      className="flex h-full min-w-0 flex-1 items-end justify-center"
                    >
                      {/* column-reverse stacks the first series at the base, so
                        the values can be walked forward. */}
                      <div
                        // A share of the slot, not a fixed gap: 90 bars with
                        // 4px gaps are wider than a phone.
                        className="flex w-4/5 max-w-7 flex-col-reverse"
                        style={{ height: `${(total / top) * 100}%` }}
                      >
                        {d.values.map((v, s) => {
                          const share = total ? (v / total) * 100 : 0;
                          if (share <= 0) {
                            return null;
                          }
                          const isTop = s === d.values.length - 1;
                          const text = d.tip ?? format(v);
                          return (
                            // Focusable so keyboard users can raise the same
                            // tooltip hover gets; the aria-label carries the
                            // value, which otherwise exists only in the tip.
                            <span
                              key={series[s] ?? s}
                              role="img"
                              // biome-ignore lint/a11y/noNoninteractiveTabindex: the tooltip value must be reachable by keyboard, not hover-only (WCAG 1.4.13 / 2.1.1)
                              tabIndex={0}
                              aria-label={`${d.label} ${series[s] ?? ''}: ${text}`}
                              className={cx(
                                'block focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-accent',
                                seriesClass?.[s] ?? (single ? 'bg-accent-muted' : seriesBg(s)),
                                isTop && 'rounded-t-[3px]',
                                s > 0 && 'mb-[1.5px]',
                              )}
                              style={{ height: `${share}%` }}
                              data-tip={`${d.label} · ${series[s] ?? ''}|${text}`}
                            />
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* One slot per bar, on the same gap as the bars, so each label
                sits under its bar. The text is a non-shrinking child that may
                be wider than its slot: a flex child overflows both sides
                equally, so it stays centred under the bar. The two end labels
                anchor inward instead so they never run past the plot. */}
            <div className="mt-1.5 flex" aria-hidden="true">
              {data.map((d, i) => (
                <span
                  key={`${d.label}-${i}`}
                  className={cx(
                    'flex min-w-0 flex-1',
                    lastIndex === 0
                      ? 'justify-center'
                      : i === 0
                        ? 'justify-start'
                        : i === lastIndex
                          ? 'justify-end'
                          : 'justify-center',
                  )}
                >
                  {(i % step.narrow === 0 || i % step.mid === 0 || i % step.wide === 0) && (
                    <span
                      className={cx(
                        'shrink-0 whitespace-nowrap font-mono text-[10px] text-text-3',
                        i % step.narrow === 0 ? 'inline' : 'hidden',
                        i % step.mid === 0 ? '@sm:inline' : '@sm:hidden',
                        i % step.wide === 0 ? '@2xl:inline' : '@2xl:hidden',
                      )}
                    >
                      {d.label.length > MAX_LABEL_CHARS
                        ? `${d.label.slice(0, MAX_LABEL_CHARS - 1)}…`
                        : d.label}
                    </span>
                  )}
                </span>
              ))}
            </div>
            <p className="mt-1 text-center text-[10px] text-text-3">{xTitle}</p>
          </div>
        </div>
      </ChartHover>
      {!single && (
        <Legend
          items={series.map((label, index) => ({ className: seriesClass?.[index], index, label }))}
        />
      )}
    </>
  );
}
