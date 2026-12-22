import type { ReactNode } from 'react';

import type { Tone } from '@/lib/tone';
import { seriesBg } from './chart/scale';
import { cx } from './cx';

export type BadgeTone = Tone;

const TONE: Record<BadgeTone, string> = {
  accent: 'text-accent border-accent-line bg-accent-dim',
  crit: 'text-crit border-crit-line bg-crit-soft',
  good: 'text-good border-good-line bg-good-soft',
  neutral: 'text-text-2 border-border bg-surface-2',
  warn: 'text-warn border-warn-line bg-warn-soft',
};

/**
 * Status pill. State is carried by the label as well as the tone, so it never
 * depends on colour alone.
 */
export function Badge({
  children,
  dot = true,
  tone = 'neutral',
}: {
  children: ReactNode;
  /** The leading dot. Drop it for badges that already carry an icon. */
  dot?: boolean;
  tone?: BadgeTone;
}) {
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider ${TONE[tone]}`}
    >
      {dot && <span className="h-1 w-1 shrink-0 rounded-full bg-current" />}
      {children}
    </span>
  );
}

/** Tone as bare ink / fill, for callers that need the colour without the pill. */
export const TONE_TEXT: Record<BadgeTone, string> = {
  accent: 'text-accent',
  crit: 'text-crit',
  good: 'text-good',
  neutral: 'text-text-2',
  warn: 'text-warn',
};

// Fills, so `neutral` is `bg-series-none` rather than a surface token — these
// are painted on a `bg-surface-2` track, against which a surface fill is
// invisible. TONE.neutral above keeps its surface background: that one is a
// pill with a border and text, so it does not rely on fill contrast alone.
export const TONE_BG: Record<BadgeTone, string> = {
  accent: 'bg-accent',
  crit: 'bg-crit',
  good: 'bg-good',
  neutral: 'bg-series-none',
  warn: 'bg-warn',
};

// The hue sits in the border and the dot, never in the 10px text: series colours
// are tuned as fills (3:1), and as ink on their own tint they fell to 2.4:1.
const SERIES_BADGE = [
  'border-series-1/60 bg-series-1/10',
  'border-series-2/60 bg-series-2/10',
  'border-series-3/60 bg-series-3/10',
  'border-series-4/60 bg-series-4/10',
  'border-series-5/60 bg-series-5/10',
  'border-series-6/60 bg-series-6/10',
] as const;

/**
 * Badge for a member of a categorical set — a session shape, an agent kind.
 * Distinct from `Badge`, whose tones are reserved for state: a category is not
 * good or bad, and colouring it as though it were misreads the data.
 *
 * `index` is the entity's fixed position, so a category keeps its colour
 * regardless of what else is on screen. `null` renders neutral, for members
 * that mean "none" rather than a real category.
 */
export function SeriesBadge({ children, index }: { children: ReactNode; index: number | null }) {
  const series = index === null ? undefined : SERIES_BADGE[index];
  return (
    <span
      className={cx(
        'inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[10px] tracking-wider',
        series ? `${series} text-text` : TONE.neutral,
      )}
    >
      {series && index !== null && (
        <span className={cx('h-1.5 w-1.5 shrink-0 rounded-full', seriesBg(index))} />
      )}
      {children}
    </span>
  );
}
