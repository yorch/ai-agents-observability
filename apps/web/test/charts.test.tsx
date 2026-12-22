import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ActivityCalendar } from '../src/components/team-org/ActivityCalendar';
import { CostDurationScatter, durationTicks } from '../src/components/team-org/CostDurationScatter';
import { BarChart, HBars } from '../src/components/ui';
import { axisMoney, axisTicks, labelStep, niceMax } from '../src/components/ui/chart/scale';
import { held } from '../src/lib/small-groups';
import type { ScopedTrendPoint } from '../src/lib/trend-queries';

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, '\n')
    .split('\n')
    .filter(Boolean);

describe('axis labels', () => {
  it.each([0.0074, 0.02, 0.9, 3, 9.6, 48, 730, 1900, 12_000])(
    'money ticks up to %s are all different',
    (max) => {
      const labels = axisTicks(niceMax(max)).map(axisMoney);
      expect(new Set(labels).size, labels.join(' ')).toBe(labels.length);
    },
  );

  it('duration ticks are at most five round clock times that cover the data', () => {
    for (const max of [45, 900, 5000, 40_000, 200_000, 900_000]) {
      const ticks = durationTicks(max);
      expect(ticks.length).toBeLessThanOrEqual(5);
      expect(ticks.at(-1)).toBeGreaterThanOrEqual(max);
      expect(ticks.every((t) => t % 60 === 0)).toBe(true);
    }
  });

  it('prints only as many category labels as fit side by side', () => {
    for (const [count, chars, width] of [
      [90, 6, 220],
      [30, 6, 384],
      [12, 18, 220],
    ] as const) {
      const printed = Math.ceil(count / labelStep(count, chars, width));
      expect(printed * chars * 6).toBeLessThanOrEqual(width);
    }
    expect(labelStep(5, 6, 672)).toBe(1);
  });
});

describe('BarChart', () => {
  const chart = renderToStaticMarkup(
    <BarChart
      data={[
        { label: 'Dec 1', tip: '3 PRs · $4.00', values: [3] },
        { label: 'Dec 8', values: [5] },
      ]}
      format={(v) => String(v)}
      integer
      series={['Merged PRs']}
      xTitle="Week starting (UTC)"
      yTitle="Merged PRs"
    />,
  );

  it('names both axes', () => {
    expect(text(chart)).toEqual(expect.arrayContaining(['Week starting (UTC)', 'Merged PRs']));
  });

  it('keeps every mark reachable, with the longer tip as its name', () => {
    expect(chart.match(/tabindex="0"/gi)).toHaveLength(2);
    expect(chart).toContain('data-tip="Dec 1 · Merged PRs|3 PRs · $4.00"');
    expect(chart).toContain('aria-label="Dec 1 Merged PRs: 3 PRs · $4.00"');
  });
});

describe('HBars', () => {
  const widths = (values: number[]) =>
    [
      ...renderToStaticMarkup(
        <HBars rows={values.map((value, i) => ({ display: `${value}`, label: `m${i}`, value }))} />,
      ).matchAll(/width:([\d.]+)%/g),
    ].map((m) => Number(m[1]));

  it('scales to the largest value, also when every value is under 1', () => {
    expect(widths([0.094, 0.006])[0]).toBe(100);
    expect(widths([0, 0])).toEqual([0, 0]);
  });
});

describe('ActivityCalendar', () => {
  it('puts each day under its weekday and draws only the period', () => {
    // 2026-12-02 is a Wednesday.
    const html = renderToStaticMarkup(
      <ActivityCalendar
        period={{
          end: new Date('2026-12-10T12:00:00Z'),
          start: new Date('2026-12-02T00:00:00Z'),
        }}
        points={held<ScopedTrendPoint>([])}
      />,
    );
    const tips = [...html.matchAll(/data-tip="([^"|]+)\|/g)].map((m) => m[1]);
    expect(tips).toHaveLength(9);
    for (const tip of tips) {
      const [weekday, date] = [tip?.slice(0, 3), tip?.slice(5)];
      expect(
        new Date(`${date} UTC`).toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short' }),
      ).toBe(weekday);
    }
  });
});

describe('CostDurationScatter', () => {
  it('prints the size of a group and names both axes', () => {
    const html = renderToStaticMarkup(
      <CostDurationScatter
        aggregate
        points={[
          {
            costStepUsd: 0.05,
            costUsd: 0,
            durationSeconds: 300,
            durationStepSeconds: 300,
            sessionCount: 41,
          },
        ]}
      />,
    );
    expect(text(html)).toEqual(expect.arrayContaining(['Cost (USD)', 'Duration', '41', '10m']));
  });
});
