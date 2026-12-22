const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * A `from` / `to` filter value as an instant, or undefined when it is empty or not a
 * date. The one parser for every list, export, search and report filter (web and MCP).
 *
 * A date with no time names a whole UTC day, so as an `end` it means the last
 * millisecond of that day: the queries compare with `<=`, and midnight would drop
 * everything that happened on the day the reader picked. A value with a time is taken
 * exactly as given.
 */
export function parseDayBound(
  raw: string | null | undefined,
  bound: 'start' | 'end',
): Date | undefined {
  if (!raw) {
    return undefined;
  }
  const value = DATE_ONLY.test(raw)
    ? `${raw}T${bound === 'end' ? '23:59:59.999' : '00:00:00.000'}Z`
    : raw;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}
