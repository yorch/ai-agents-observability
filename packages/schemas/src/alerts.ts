// Alerting thresholds shared between apps/web (render-time anomaly banners,
// org-queries.getAnomalies) and apps/ingest (the scheduled evaluate-alerts job,
// P9-001). Single source of truth so the dashboard and the alert engine never
// drift apart. apps/ingest cannot import from apps/web, so these live in the
// shared schemas package.

import { z } from 'zod';

export type AlertRuleType =
  | 'spend_spike'
  | 'high_error_rate'
  | 'unknown_model_surge'
  | 'autonomy_surge'
  | 'budget_threshold'
  | 'routing_waste'
  | 'disallowed_model'
  | 'secret_exposure'
  | 'team_spend_spike'
  | 'mcp_token_reuse'
  | 'mcp_stepup_denied_burst';

/**
 * The admin audit log page that shows the rows an alert was raised from, or null for a rule that
 * is not raised from audit rows. A path on web without a person in it: alerts go to channels.
 */
export function alertAuditPath(ruleType: string): string | null {
  switch (ruleType) {
    case 'mcp_token_reuse':
      return '/admin/audit?action=MCP_TOKEN_REUSE_DETECTED';
    case 'mcp_stepup_denied_burst':
      return '/admin/audit?action=MCP_STEPUP_DENIED';
    default:
      return null;
  }
}

export type AlertSeverity = 'warn' | 'critical';

// Spend-spike: compare the recent window's average day with the prior baseline window's
// days. Fire above WARN sigma, escalate to critical above CRITICAL sigma.
export const SPEND_SPIKE_WINDOW_DAYS = 7;
export const SPEND_SPIKE_BASELINE_DAYS = 14;
export const SPEND_SPIKE_WARN_SIGMA = 2;
export const SPEND_SPIKE_CRITICAL_SIGMA = 3;
/** Baseline days needed after the first day with any spend; fewer say nothing about "usual". */
export const SPEND_SPIKE_MIN_BASELINE_DAYS = 7;

export type SpendSpike = {
  /** Mean spend per baseline day. */
  avgCost: number;
  /** Mean spend per day in the recent window. */
  currentCost: number;
  severity: AlertSeverity;
  sigma: number;
  stddev: number;
};

/** First UTC day (inclusive) and end (exclusive) of the days {@link detectSpendSpike} reads. */
export function spendSpikeRange(now: Date): { end: Date; start: Date } {
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const days = SPEND_SPIKE_WINDOW_DAYS + SPEND_SPIKE_BASELINE_DAYS;
  return { end, start: new Date(end.getTime() - days * 86_400_000) };
}

/**
 * The org spend-spike decision, shared by the alert and the dashboard banner. Both sides are
 * per day: comparing the window's total with a baseline day fires on perfectly steady spend.
 *
 * `daily` holds spend per UTC day (`YYYY-MM-DD`) in {@link spendSpikeRange}. Only complete days
 * count, so today's partial spend cannot hide a rise. A day without a row spent nothing, except
 * before the first day with spend, which is when recording started.
 */
export function detectSpendSpike(
  daily: ReadonlyArray<{ cost: number; day: string }>,
  now: Date,
): SpendSpike | null {
  const { start } = spendSpikeRange(now);
  const costs = new Map(daily.map((d) => [d.day, d.cost]));
  const series = Array.from(
    { length: SPEND_SPIKE_WINDOW_DAYS + SPEND_SPIKE_BASELINE_DAYS },
    (_, i) => costs.get(new Date(start.getTime() + i * 86_400_000).toISOString().slice(0, 10)) ?? 0,
  );
  const window = series.slice(SPEND_SPIKE_BASELINE_DAYS);
  const first = series.findIndex((cost) => cost > 0);
  const baseline = first === -1 ? [] : series.slice(first, SPEND_SPIKE_BASELINE_DAYS);
  if (baseline.length < SPEND_SPIKE_MIN_BASELINE_DAYS) {
    return null;
  }
  const mean = (xs: number[]) => xs.reduce((sum, x) => sum + x, 0) / xs.length;
  const avgCost = mean(baseline);
  const currentCost = mean(window);
  const stddev = Math.sqrt(
    baseline.reduce((sum, x) => sum + (x - avgCost) ** 2, 0) / (baseline.length - 1),
  );
  if (avgCost <= 0 || stddev <= 0) {
    return null;
  }
  const sigma = (currentCost - avgCost) / stddev;
  if (sigma <= SPEND_SPIKE_WARN_SIGMA) {
    return null;
  }
  return {
    avgCost,
    currentCost,
    severity: sigma > SPEND_SPIKE_CRITICAL_SIGMA ? 'critical' : 'warn',
    sigma,
    stddev,
  };
}

// High-error-rate: tool errors / tool calls over the recent window, only once a
// minimum call volume is reached (avoids noise on tiny samples). Its own window
// constant so it can be tuned independently of the spend-spike window.
export const ERROR_RATE_WINDOW_DAYS = 7;
export const ERROR_RATE_WARN = 0.1;
export const ERROR_RATE_CRITICAL = 0.25;
export const ERROR_RATE_MIN_CALLS = 100;

// Unknown-model surge: events that priced at $0 despite real token usage (a model
// missing from the price table). Fire when the recent count exceeds this default
// (overridable per-rule via params.threshold).
export const UNKNOWN_MODEL_SURGE_DEFAULT = 50;
export const UNKNOWN_MODEL_WINDOW_HOURS = 24;

// Budget threshold: org spend over a rolling window measured against an admin-set
// budget (params.budgetUsd, optional params.windowDays). The rule is INERT until a
// positive budget is configured — there is no sensible org-agnostic default. Warn
// as spend approaches the budget, escalate to critical once it is met or exceeded.
export const BUDGET_THRESHOLD_WINDOW_DAYS = 30;
export const BUDGET_THRESHOLD_WARN_RATIO = 0.8;
export const BUDGET_THRESHOLD_CRITICAL_RATIO = 1.0;

// The single contract for a budget_threshold rule's JSON `params`, shared by the
// admin UI (validates on write), the evaluator (reads on each sweep), and the UI
// prefill — so the three never drift. Coercion + windowDays `.catch` make a
// malformed value fall back to the default window rather than producing NaN (an
// Invalid Date window that would silently disable the rule). A missing or
// non-positive budgetUsd fails the parse → the rule stays inert by design.
export const BudgetThresholdParamsSchema = z.object({
  budgetUsd: z.coerce.number().positive(),
  windowDays: z.coerce.number().int().positive().catch(BUDGET_THRESHOLD_WINDOW_DAYS),
});
export type BudgetThresholdParams = z.infer<typeof BudgetThresholdParamsSchema>;

/**
 * Parse a budget_threshold rule's params. Returns null when unconfigured or
 * invalid (no/non-positive budget) — callers treat null as "rule inert".
 */
export function parseBudgetThresholdParams(raw: unknown): BudgetThresholdParams | null {
  const result = BudgetThresholdParamsSchema.safeParse(raw ?? {});
  return result.success ? result.data : null;
}

// Routing waste: premium-tier (Opus-class) model spend on retrieval-only tool
// categories (fs_read / search) over the recent window — money that a Haiku-class
// model would have largely saved (mirrors the /org/models routing recommendation).
// Fires on absolute wasted spend so it's meaningful without a configured budget;
// the threshold is overridable per-rule via params.thresholdUsd. Critical at 2×.
export const ROUTING_WASTE_WINDOW_DAYS = 7;
export const ROUTING_WASTE_DEFAULT_USD = 25;
export const ROUTING_WASTE_CRITICAL_MULTIPLE = 2;

// Disallowed model (P10-005, model governance): spend in the recent window that
// went to models outside the org's allow-list for their agent_type. "Allowed" has
// exactly one definition — the P10-002 model policy (./model-policy.ts,
// isModelAllowed) — so this rule never re-defines it.
//
// The rule is INERT until an allow-list is configured: an agent with no
// model_policy row, or one whose allowed_models is empty, contributes ZERO
// disallowed spend. An unconfigured policy means "unconfigured", never "deny
// everything" — otherwise enabling this on a fresh install would flag every
// session. Like routing_waste it fires on absolute dollars (meaningful without a
// configured budget), overridable per-rule via params.thresholdUsd; critical at 2×.
export const DISALLOWED_MODEL_WINDOW_DAYS = 7;
export const DISALLOWED_MODEL_DEFAULT_USD = 10;
export const DISALLOWED_MODEL_CRITICAL_MULTIPLE = 2;

// Autonomy surge (R9, Human-in-the-loop governance): share of sessions running
// in a low-oversight mode (bypass / dont_ask — no per-action human gate) over the
// recent window. A rising share is oversight erosion. Only evaluated once a
// minimum session volume is reached to avoid noise. Thresholds overridable per
// rule via params.threshold (warn) / params.criticalThreshold.
export const AUTONOMY_SURGE_WINDOW_DAYS = 7;
export const AUTONOMY_SURGE_MIN_SESSIONS = 20;
export const AUTONOMY_SURGE_WARN = 0.5;
export const AUTONOMY_SURGE_CRITICAL = 0.75;

// Secret exposure: count of sessions with a secret class (SECRET_CLASSES in
// packages/redaction, so not email addresses) in the recent window.
// Fires when the count exceeds the threshold (overridable per-rule via
// params.threshold). Like unknown_model_surge, this is a count-based rule —
// a sudden spike in sessions shipping secrets is a security signal worth
// alerting on even without a configured budget.
export const SECRET_EXPOSURE_WINDOW_DAYS = 7;
export const SECRET_EXPOSURE_DEFAULT_THRESHOLD = 5;
// Cap on per-class entries included in the alert details (the same reasoning as
// UNKNOWN_MODEL_NAMES_IN_ALERT — a bounded list an operator can act on, not the
// full distribution).
export const SECRET_EXPOSURE_CLASSES_IN_ALERT = 5;

// MCP token reuse (M37): count of MCP_TOKEN_REUSE_DETECTED audit rows in the
// window. Each row means a rotated refresh token or a used authorization code was
// replayed and its token family was revoked. Fires when the count reaches the
// threshold (overridable via params.threshold; default 1 — a single replay is the
// signal) over params.windowHours (default 24). Reads audit_log only.
export const MCP_TOKEN_REUSE_DEFAULT_THRESHOLD = 1;
export const MCP_TOKEN_REUSE_DEFAULT_WINDOW_HOURS = 24;
// Cap on the per-user / per-client entries included in the alert details.
export const MCP_TOKEN_REUSE_SUBJECTS_IN_ALERT = 5;

// MCP step-up denied burst: the same user denied tier-2 approvals (MCP_STEPUP_DENIED
// audit rows) at least `threshold` times within `windowMinutes`. A human refusing
// once is normal; repeated refusals in a short window mean an agent keeps asking for
// a sensitive write (possibly prompt-injected). Counted PER USER, so one noisy user
// cannot be hidden by, or blamed on, others. Reads audit_log only. PROFILE_UPDATED
// deliberately has no rule: me_update_profile is already rate-limited (5 per day).
export const MCP_STEPUP_DENIED_BURST_DEFAULT_THRESHOLD = 3;
// evaluate-alerts is a daily job, so the evaluator looks back from the last SUCCESSFUL
// evaluate-alerts run (a cursor) and applies the sliding window to every row. This is
// the fallback lookback when no run has succeeded yet (params.lookbackHours overrides)...
export const MCP_STEPUP_DENIED_BURST_DEFAULT_LOOKBACK_HOURS = 24;
// ...and the ceiling on how far back a stale cursor may reach after skipped runs.
export const MCP_STEPUP_DENIED_BURST_MAX_LOOKBACK_HOURS = 168;
export const MCP_STEPUP_DENIED_BURST_DEFAULT_WINDOW_MINUTES = 15;
// Cap on the per-user entries included in the alert details.
export const MCP_STEPUP_DENIED_BURST_USERS_IN_ALERT = 5;

// Team spend spike (C2): per-team z-score anomaly detection on daily spend.
// Same statistical approach as the org-wide spend_spike, but scoped to each
// team's own baseline. A team with a small or new history has higher variance,
// so the warn sigma is slightly above the org-wide 2σ to reduce false positives.
// The rule fires when ANY team exceeds the warn sigma; the details carry a
// capped list of the spiking teams with their stats (team slug, current cost,
// avg, stddev, sigma — all aggregate, no individual identifiers).
export const TEAM_SPEND_SPIKE_WINDOW_DAYS = 7;
export const TEAM_SPEND_SPIKE_BASELINE_DAYS = 14;
export const TEAM_SPEND_SPIKE_WARN_SIGMA = 2.5;
export const TEAM_SPEND_SPIKE_CRITICAL_SIGMA = 3.5;
// Minimum baseline days required to compute a meaningful stddev. Below this,
// the team is too new for a z-score to be trustworthy — a 5-sample stddev is
// too noisy. Half the baseline window is a reasonable floor.
export const TEAM_SPEND_SPIKE_MIN_BASELINE_DAYS = 10;
// Cap on teams listed in the alert details.
export const TEAM_SPEND_SPIKE_TEAMS_IN_ALERT = 5;
