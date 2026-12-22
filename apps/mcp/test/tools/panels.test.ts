import { describe, expect, it } from 'vitest';

import {
  MAX_PANEL_ROWS,
  toPanel,
  toPanelWithExtras,
  toSeriesPanel,
} from '../../src/tools/org/shared';

const days = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ day: `d${String(i).padStart(3, '0')}`, sessions: i }));

describe('panels', () => {
  it('returns a bounded series whole: the newest day and the last hour are there', () => {
    const trend = toSeriesPanel('trends', days(91));
    expect(trend).toMatchObject({ truncated: false });
    expect(trend.rows.at(-1)).toEqual([{ untrusted: true, value: 'd090' }, 90]);
    expect(toSeriesPanel('heatmap', days(168)).rows).toHaveLength(168);
  });

  it('a capped list says how much is missing, beside any other hint', () => {
    const p = toPanel('models', days(120), 'Some filters were ignored.');
    expect(p.rows).toHaveLength(MAX_PANEL_ROWS);
    expect(p.truncated).toBe(true);
    expect(p.hint).toBe('Showing the first 50 of 120 rows. Some filters were ignored.');
    expect(toPanel('models', days(3)).hint).toBeUndefined();
  });

  it('keeps the totals and the smaller lists beside the main table', () => {
    const p = toPanelWithExtras('prompts', {
      intents: days(3),
      other: days(1),
      suppressed: 2,
      totalSessions: 40,
    });
    expect(p.view).toBe('prompts');
    expect(p.rows).toHaveLength(3);
    expect(p.hint).toContain('extra_panels');
    expect(p.extra_panels?.map((x) => x.view)).toEqual(['prompts', 'prompts.other']);
    expect(p.extra_panels?.[0]?.rows).toEqual([
      [{ untrusted: true, value: 'suppressed' }, 2],
      [{ untrusted: true, value: 'totalSessions' }, 40],
    ]);
  });

  it('adds nothing when there is nothing more to show', () => {
    expect(toPanelWithExtras('models', days(2)).extra_panels).toBeUndefined();
    expect(toPanelWithExtras('roi', { spend: 1 }).extra_panels).toBeUndefined();
  });
});
