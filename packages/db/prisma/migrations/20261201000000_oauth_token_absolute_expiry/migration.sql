-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- oauth_tokens.absolute_expires_at (docs/mcp/REVIEW-final.md N1): the end of the whole
-- refresh family, copied onto every row at mint. Before this column the family's
-- absolute deadline was derived from its FIRST row, so GC had to keep every expired row
-- of a family that still had a live row, and each batch re-scanned all of them (0.86 s
-- per batch at 2M rows, growing linearly). With the deadline on each row, GC is a plain
-- range delete on the existing oauth_tokens_expires_at_idx and costs O(rows deleted).
--
-- Prisma 7 does NOT run a migration directory as one transaction (a failure mid-file
-- leaves earlier statements applied), and `SET LOCAL` outside a transaction block is a
-- no-op with a warning. So:
--   * the timeouts are SESSION-level SET (the runner applies the directory on one
--     connection) and are RESET at the end;
--   * every statement is idempotent, so a failed run is fixed by
--     `prisma migrate resolve --rolled-back 20261201000000_oauth_token_absolute_expiry`
--     and a re-run.
-- Existing rows (none in a released install) are backfilled with their own expires_at,
-- which can only shorten a family, never extend it.
-- Never edit this file after it has been applied anywhere; add a new directory.

SET lock_timeout = '10s';
SET statement_timeout = '15min';

-- AlterTable
ALTER TABLE "oauth_tokens" ADD COLUMN IF NOT EXISTS "absolute_expires_at" TIMESTAMPTZ(6);

UPDATE "oauth_tokens" SET "absolute_expires_at" = "expires_at" WHERE "absolute_expires_at" IS NULL;

ALTER TABLE "oauth_tokens" ALTER COLUMN "absolute_expires_at" SET NOT NULL;

RESET lock_timeout;
RESET statement_timeout;
