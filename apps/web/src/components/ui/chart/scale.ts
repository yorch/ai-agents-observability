// Shared chart maths. Every chart in the app derives its geometry here so
// axes, gridlines and bar widths stay consistent across pages.

/** The six categorical series, in fixed assignment order. */
export const SERIES_BG = [
  'bg-series-1',
  'bg-series-2',
  'bg-series-3',
  'bg-series-4',
  'bg-series-5',
  'bg-series-6',
] as const;

export const SERIES_COUNT = SERIES_BG.length;

/**
 * Colour follows the entity, never its rank — so callers pass a stable index
 * (position in the canonical entity list), not the sorted position. Anything
 * past the sixth entity folds into "Other" rather than inventing a hue.
 */
export function seriesBg(index: number): string {
  return SERIES_BG[Math.min(index, SERIES_COUNT - 1)] ?? SERIES_BG[0];
}

/**
 * Folds a list down to at most six entries so no two entities share a hue.
 * `combine` builds the "Other" row from the tail — a 7th series is never a
 * generated colour.
 */
export function foldToSeries<T>(items: T[], combine: (tail: T[]) => T): T[] {
  if (items.length <= SERIES_COUNT) {
    return items;
  }
  return [...items.slice(0, SERIES_COUNT - 1), combine(items.slice(SERIES_COUNT - 1))];
}

/**
 * Rounds an axis maximum up to a readable step so gridlines land on values a
 * person would choose (250, 500, 1k) rather than on the data's exact peak.
 */
export function niceMax(max: number, ticks = 4): number {
  if (max <= 0) {
    return 1;
  }
  const rough = max / ticks;
  const mag = 10 ** Math.floor(Math.log10(rough));
  const norm = rough / mag;
  const step = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return step * mag * ticks;
}

export function axisTicks(max: number, count = 4): number[] {
  return Array.from({ length: count + 1 }, (_, i) => (max / count) * i);
}

/**
 * Money for axis labels: 0 · $0.0025 · $2.50 · $250 · $1.25k. Never rounds two
 * gridlines to the same text; "$0 $0 $0" is not an axis.
 */
export function axisMoney(v: number): string {
  if (v === 0) {
    return '0';
  }
  if (v >= 1000) {
    return `$${Number((v / 1000).toPrecision(3))}k`;
  }
  const n = Number(v.toPrecision(3));
  const decimals = String(n).split('.')[1]?.length ?? 0;
  return `$${decimals === 0 ? n : n.toFixed(Math.max(2, decimals))}`;
}

/** Percent for axis labels (input 0-100): one decimal only where the step needs it. */
export function axisPercent(v: number): string {
  return `${Number(v.toPrecision(3))}%`;
}

/** Width of one 10px mono character, and the clear space kept between two labels. */
const LABEL_CHAR_PX = 6.1;
const LABEL_GAP_PX = 6;

/**
 * Print every nth category label so that neighbours cannot touch in a plot
 * `plotPx` wide. A label is centred under its bar, except the first and last,
 * which are anchored inward: that pair needs one and a half label widths.
 */
export function labelStep(count: number, longestLabel: number, plotPx: number): number {
  const slot = longestLabel * LABEL_CHAR_PX * 1.5 + LABEL_GAP_PX;
  return Math.max(1, Math.ceil(count / Math.max(1, Math.floor(plotPx / slot))));
}
