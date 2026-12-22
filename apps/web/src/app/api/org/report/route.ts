import type { NextRequest } from 'next/server';
import { withRouteLogging } from '@/lib/api-logging';
import { getOrgReport, getOrgReportAnalytics } from '@/lib/reporting-queries';
import { reportDays, reportResponse } from '@/lib/reporting-route';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { shownRows } from '@/lib/small-groups';

export const dynamic = 'force-dynamic';

export const GET = withRouteLogging('org.report', async (req: NextRequest) => {
  const { orgRole } = await requireOrgViewer();
  const canView = canViewIndividuals(orgRole);
  // One window for the digest and the analytics alike. This route used to build
  // the digest from `range` while the charts came from a parseReportRange() over
  // from/to/repo, so a download could disagree with itself.
  const days = reportDays(req.nextUrl.searchParams.get('range'));
  const [report, { concurrency, heatmap, notes, scatter, trends }] = await Promise.all([
    getOrgReport(days, canView),
    getOrgReportAnalytics(days, canView),
  ]);
  report.notes.push(...notes);
  report.analytics = {
    concurrency: shownRows(concurrency).map((p) => ({
      ...p,
      day: p.day.toISOString().slice(0, 10),
    })),
    heatmap: shownRows(heatmap),
    scatter,
    trends: shownRows(trends).map((p) => ({
      costUsd: p.costUsd,
      day: p.day.toISOString().slice(0, 10),
      sessionCount: p.sessionCount,
    })),
  };
  return reportResponse(report, req.nextUrl.searchParams.get('format'));
});
