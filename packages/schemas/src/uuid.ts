/** The text form of a Postgres `uuid`, for callers that need a pattern (a zod `.regex`). */
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Whether a value can be bound to a Postgres `uuid` column. Any version is accepted:
 * this guards the cast (a malformed id is "not found", not a database error), it does
 * not validate how the id was minted.
 */
export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}
