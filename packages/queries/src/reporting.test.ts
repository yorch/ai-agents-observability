import { describe, expect, test } from 'vitest';
import {
  csvCell,
  formatReportDelta,
  type ReportDigest,
  reportBundle,
  reportCsv,
  reportHtml,
  reportMarkdown,
} from './reporting';

const report: ReportDigest = {
  generatedAt: '2026-08-27T00:00:00.000Z',
  metrics: [
    { current: 12.4, label: 'Cost', prior: 10.5, unit: 'usd' },
    { current: 3, label: 'Sessions', prior: 0, unit: 'count' },
  ],
  notes: ['Only interactive runs are included.'],
  period: { days: 7, end: '2026-08-24', start: '2026-08-18' },
  scope: { label: 'My', type: 'me' },
  topModels: [{ costUsd: 12.4, model: 'codex', sessions: 3 }],
  topTools: [{ calls: 9, name: 'shell' }],
};

describe('reporting renderers', () => {
  test('uses a completed comparison period and a safe zero-baseline label', () => {
    const markdown = reportMarkdown(report);
    expect(markdown).toContain('Trailing 7-day period, compared with the preceding 7 days.');
    expect(markdown).toContain('+3 (new)');
    const spend = report.metrics.find((metric) => metric.label === 'Cost');
    expect(spend && formatReportDelta(spend)).toBe('+$1.90 (+18%)');
  });

  test('includes report metadata, aggregate detail, and caveats in Markdown', () => {
    const markdown = reportMarkdown(report);
    expect(markdown).toContain('## My agent digest — 2026-08-18 to 2026-08-24');
    expect(markdown).toContain('### Top models');
    expect(markdown).toContain('### Top tools');
    expect(markdown).toContain('Only interactive runs are included.');
  });

  test('protects CSV cells from spreadsheet formula injection', () => {
    expect(csvCell('-2.1')).toBe('-2.1');
    expect(csvCell('-2+3')).toBe(`"'-2+3"`);
    expect(csvCell('=HYPERLINK("https://bad.example")')).toBe(
      `"'=HYPERLINK(""https://bad.example"")"`,
    );
    expect(reportCsv({ ...report, topTools: [{ calls: 1, name: '=SUM(A1:A2)' }] })).toContain(
      "'=SUM(A1:A2)",
    );
  });

  test('creates an aggregate-only bundle with portable report files', () => {
    const bundle = reportBundle(report);
    expect(bundle.manifest.visibility).toEqual({
      includesMemberLevelData: false,
      includesTranscripts: false,
      policy: 'self-aggregate',
    });
    expect(bundle.files.map((file) => file.path)).toEqual([
      'report.json',
      'report.md',
      'report.csv',
      'report.html',
    ]);
    expect(bundle.files.find((file) => file.path === 'report.json')?.content).toContain(
      '"topModels"',
    );
  });

  test('escapes untrusted labels in the HTML snapshot', () => {
    const html = reportHtml({ ...report, scope: { label: '<Org>', type: 'org' } });
    expect(html).toContain('&lt;Org&gt;');
    expect(html).not.toContain('<Org>');
  });
});

describe('the change columns of the CSV', () => {
  const change = (current: number, prior: number | null, unit: 'count' | 'percent' | 'usd') =>
    reportCsv({ ...report, metrics: [{ current, label: 'M', prior, unit }] }).split('\n')[1];

  test('are plain numbers, without the apostrophe the formula guard adds', () => {
    expect(change(9.26, 5.23, 'usd')).toBe('summary,M,$9.26,$5.23,4.03,77.1');
    expect(change(32.9, 35, 'percent')).toBe('summary,M,32.9%,35.0%,-2.1,-6');
    expect(change(4, 0, 'count')).toBe('summary,M,4,0,4,');
  });

  test('stay empty when the prior period is hidden, so it cannot be worked out', () => {
    expect(change(9.26, null, 'usd')).toBe('summary,M,$9.26,hidden,,');
  });

  test('give every row the same number of columns', () => {
    const rows = reportCsv(report).trim().split('\n');
    expect(rows[0]?.split(',')).toHaveLength(6);
    for (const row of rows.filter((line) => !line.includes('"'))) {
      expect(row.split(','), row).toHaveLength(6);
    }
  });
});
