import { parseDayBound } from '@ai-agents-observability/schemas';
export type ReportRange = {
  days: number;
  start: Date;
  end: Date;
  timezone: string;
  from: string;
  to: string;
};

const DAY = 86_400_000;

export function parseReportRange(
  params: { range?: string; from?: string; to?: string; tz?: string },
  now = new Date(),
): ReportRange {
  const timezone = params.tz && isValidTimezone(params.tz) ? params.tz : 'UTC';
  const end = params.to ? (parseDayBound(params.to, 'end') ?? now) : now;
  const start = params.from
    ? (parseDayBound(params.from, 'start') ?? now)
    : new Date(end.getTime() - (allowedDays(params.range) ?? 30) * DAY);
  const boundedEnd = end > now ? now : end;
  const boundedStart =
    start < new Date(boundedEnd.getTime() - 366 * DAY)
      ? new Date(boundedEnd.getTime() - 366 * DAY)
      : start;
  const days = Math.max(1, Math.ceil((boundedEnd.getTime() - boundedStart.getTime()) / DAY));
  return {
    days,
    end: boundedEnd,
    from: boundedStart.toISOString().slice(0, 10),
    start: boundedStart,
    timezone,
    to: boundedEnd.toISOString().slice(0, 10),
  };
}

export function allowedDays(raw?: string): number | undefined {
  const days = Number(raw);
  return [7, 30, 90].includes(days) ? days : undefined;
}

function isValidTimezone(timezone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone }).format();
    return true;
  } catch {
    return false;
  }
}
