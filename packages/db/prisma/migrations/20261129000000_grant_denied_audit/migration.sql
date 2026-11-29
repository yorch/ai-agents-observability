-- Hand-hardened (see packages/db/AGENTS.md, "After the first release").
-- Adds the dedicated AuditAction for a refused/denied access grant (refused
-- self-approval, admin denial). Previously a refused self-approval was audited
-- as GRANT_REQUESTED, which misattributed a refusal as a fresh request.
--   * ALTER TYPE ... ADD VALUE IF NOT EXISTS (safe on a database that already
--     carries the value: hand-applied, earlier branch)
-- Nothing here USES the new enum value, which is what makes ADD VALUE legal
-- inside the transaction Prisma wraps this file in (PG12+).
-- Layer 1 (prisma migrate deploy): applied exactly once per database by name.
-- Never edit this file after it has been applied anywhere; add a new directory.

-- AlterEnum
ALTER TYPE "AuditAction" ADD VALUE IF NOT EXISTS 'GRANT_DENIED';
