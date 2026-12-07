-- 0006_mcp_stepup_denied_burst_rule.sql
--
-- Seeds the `mcp_stepup_denied_burst` alert rule. A SECURITY rule: it fires when the
-- SAME user has at least `threshold` MCP_STEPUP_DENIED audit rows inside
-- `windowMinutes`, i.e. the owner keeps refusing tier-2 approvals an agent asked for
-- (a possibly prompt-injected agent retrying a sensitive write). Evaluated by ingest
-- from audit_log only.
--
-- The evaluator applies the window as a SLIDING window from a cursor (the start of the
-- last successful evaluate-alerts run, at most 7 days back; params.lookbackHours, 24 h,
-- is the fallback before any run), because evaluate-alerts runs once a day.
-- `cadence_minutes` is 1440 (daily) to say so truthfully; nothing reads the column.
--
-- ENABLED by default, like 0005: a human denying one approval is normal and stays
-- silent, so a healthy install adds no noise. Defaults: threshold 3, windowMinutes 15
-- (packages/schemas/src/alerts.ts MCP_STEPUP_DENIED_BURST_*). Disabling, silencing or
-- raising the threshold is tier 2 over MCP (packages/actions SECURITY_RULE_TYPES).
-- There is deliberately NO rule for PROFILE_UPDATED: me_update_profile is already
-- limited to 5 per day.
--
-- Idempotent and forward-only: an admin's later edits to the row survive a re-run
-- (NOT EXISTS, never an update). A NEW numbered file; 0005 is closed.
INSERT INTO "alert_rules" ("id", "name", "rule_type", "params", "enabled", "cadence_minutes")
SELECT gen_random_uuid(), 'MCP step-up denied burst', 'mcp_stepup_denied_burst', '{"threshold": 3, "windowMinutes": 15}'::jsonb, true, 1440
WHERE NOT EXISTS (
  SELECT 1 FROM "alert_rules" existing WHERE existing."rule_type" = 'mcp_stepup_denied_burst'
);
