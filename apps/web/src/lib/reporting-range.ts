import { parseDayBound } from '@ai-agents-observability/schemas';
import { fmtDate, fmtDateTime } from './fmt';

export type ReportRange = {
  /** A from/to window is in effect, so no trailing preset is selected. */
  custom: boolean;
  days: number;
  end: Date;
  from: string;
  /** The period in words: "last 30 days", "Dec 1, 2026 to Dec 9, 2026 (9 days)". */
  label: string;
  /** Why the asked window could not be used; the default period is shown instead. */
  problem: string | null;
  start: Date;
  timezone: string;
  to: string;
};

type RawParam = string | string[] | undefined;

const DAY = 86_400_000;
const MAX_DAYS = 366;

const single = (value: RawParam) => (Array.isArray(value) ? value[0] : value) || undefined;

/**
 * What is wrong with a from/to pair, or null. A page that applied neither date, or an inverted
 * pair, used to answer "no activity", which reads as a fact about the data.
 */
export function dayRangeProblem(rawFrom: RawParam, rawTo: RawParam): string | null {
  const [from, to] = [single(rawFrom), single(rawTo)];
  const start = parseDayBound(from, 'start');
  const end = parseDayBound(to, 'end');
  if (from && !start) {
    return `"${from}" is not a date. Use the form 2026-12-31.`;
  }
  if (to && !end) {
    return `"${to}" is not a date. Use the form 2026-12-31.`;
  }
  return start && end && start > end ? 'The From date is after the To date.' : null;
}

/**
 * A From/To filter for the reader. A report links with the exact time its period starts and
 * ends, which a date input cannot hold: it gets the day (`dayInputValue`), and the chip says
 * the time.
 */
export function dayFilterLabel(raw: string): string {
  const at = parseDayBound(raw, 'start');
  return at && /T/.test(raw) ? `${fmtDateTime(at)} UTC` : raw;
}

export function dayInputValue(at: Date | undefined): string {
  return at?.toISOString().slice(0, 10) ?? '';
}

export function parseReportRange(
  params: { from?: RawParam; range?: RawParam; to?: RawParam; tz?: RawParam },
  now = new Date(),
): ReportRange {
  const tz = single(params.tz);
  const timezone = tz && isValidTimezone(tz) ? tz : 'UTC';
  const preset = allowedDays(single(params.range)) ?? 30;

  let problem = dayRangeProblem(params.from, params.to);
  let from = problem ? undefined : parseDayBound(single(params.from), 'start');
  let to = problem ? undefined : parseDayBound(single(params.to), 'end');
  if (from && from > now) {
    problem = 'The From date is in the future.';
    from = undefined;
    to = undefined;
  }

  const end = to && to < now ? to : now;
  const earliest = new Date(end.getTime() - MAX_DAYS * DAY);
  const wanted = from ?? new Date(end.getTime() - preset * DAY);
  const start = wanted < earliest ? earliest : wanted;
  const days = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / DAY));
  const custom = Boolean(from || to);
  return {
    custom,
    days,
    end,
    from: start.toISOString().slice(0, 10),
    label: custom
      ? `${fmtDate(start)} to ${fmtDate(end)} (${days} ${days === 1 ? 'day' : 'days'})`
      : `last ${days} days`,
    problem,
    start,
    timezone,
    to: end.toISOString().slice(0, 10),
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
