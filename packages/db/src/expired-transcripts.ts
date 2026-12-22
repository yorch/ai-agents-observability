import { Prisma } from './generated/client/client';

/**
 * Which stored transcripts the retention cleanup deletes. One definition, so the number an admin
 * confirms on `/admin/retention` is the number the ingest `sweep-retention` job acts on.
 *
 * Effective days = the owner's primary team override (if set and non-zero), else the global
 * default, clamped to the org maximum. `NULLIF(x, 0)` makes 0 mean "disabled" at both levels:
 * a team value of 0 falls back to the default (never "delete everything"), and a default of 0
 * with no override excludes the row. The `IS NOT NULL` guard is required because `LEAST()`
 * ignores NULLs.
 *
 * Returns the `FROM ... WHERE` of a query over `sessions s`.
 */
export function expiredTranscriptsSql(opts: {
  defaultDays: number;
  maxDays: number;
  /** When the cleanup runs; the database's now when absent. */
  at?: Date;
  /** Count one team's transcripts, as if its override were `days` (null: no override). */
  team?: { id: string; days: number | null };
}): Prisma.Sql {
  const at = opts.at ? Prisma.sql`${opts.at}::timestamptz` : Prisma.sql`NOW()`;
  const override = opts.team ? Prisma.sql`${opts.team.days}::int` : Prisma.sql`t.retention_days`;
  const days = Prisma.sql`COALESCE(NULLIF(${override}, 0), NULLIF(${opts.defaultDays}::int, 0))`;
  const onlyTeam = opts.team
    ? Prisma.sql`AND u.primary_team_id = ${opts.team.id}::uuid`
    : Prisma.empty;
  // run-kind-exempt: storage lifecycle. A CI or eval transcript ages out like any other.
  return Prisma.sql`
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    LEFT JOIN teams t ON t.id = u.primary_team_id
    WHERE s.transcript_s3_key IS NOT NULL
      AND ${days} IS NOT NULL
      AND s.transcript_uploaded_at < ${at} - (LEAST(${days}, ${opts.maxDays}::int) * INTERVAL '1 day')
      ${onlyTeam}
  `;
}
