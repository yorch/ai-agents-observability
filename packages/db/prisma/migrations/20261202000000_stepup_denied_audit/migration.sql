-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- Adds the dedicated AuditAction for a tier-2 step-up approval the human DENIED in
-- the web UI (an agent, possibly prompt-injected, asked for a sensitive write and
-- the owner refused). Before this a denial wrote no audit row at all.
--   * ALTER TYPE ... ADD VALUE IF NOT EXISTS (safe on a database that already
--     carries the value: hand-applied, earlier branch, or a retried attempt)
-- Nothing here USES the new enum value, which is what makes ADD VALUE legal
-- inside the transaction Prisma may wrap this file in (PG12+). A directory is NOT
-- one transaction under Prisma 7, so the single statement is idempotent on retry.
-- No table is touched, so no lock_timeout is needed (an enum ADD VALUE takes no
-- table lock); the lock_timeout/RESET pattern of 20261130000000 is for index builds.
-- Layer 1 (prisma migrate deploy): applied exactly once per database by name.
-- Never edit this file after it has been applied anywhere; add a new directory.

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'MCP_STEPUP_DENIED';
