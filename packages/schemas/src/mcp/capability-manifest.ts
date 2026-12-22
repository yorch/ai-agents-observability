// Capability manifest (design 4.4): maps EVERY web capability to the MCP tool(s) that
// expose it, or to an explicit exclusion with a reason. "Full parity" stays true as web
// evolves because `capability-manifest.test.ts` enumerates the web app's pages, route
// handlers and `'use server'` exports and fails when one has no entry.
//
// Capability ids (paths relative to `apps/web/src/app`):
//   page:/me/sessions/[id]                      a `page.tsx`
//   route:api/me/report/route.ts#GET            an HTTP method export of a `route.ts`
//   action:admin/jobs/actions.ts#triggerJob     an export of an `actions.ts`
//   virtual:<name>                              a capability with no file of its own (an
//                                               operation the web UI also offers inside a
//                                               page that is otherwise mapped), listed so
//                                               its exclusion is visible.

export type CapabilityEntry = { tools: readonly string[]; note?: string } | { excluded: string };

const t = (...tools: string[]): CapabilityEntry => ({ tools });
const x = (excluded: string): CapabilityEntry => ({ excluded });

const CREDENTIAL = 'credential flow: authentication stays in the browser';
const OAUTH_PAGE = 'served by the OAuth consent flow, not a tool';

export const CAPABILITY_MANIFEST: Readonly<Record<string, CapabilityEntry>> = {
  // ── server actions ────────────────────────────────────────────────────────
  'action:admin/access-grants/actions.ts#approveAllPending': x(
    'replaced by admin_approve_grants with explicit ids (no approve-all over MCP)',
  ),
  'action:admin/access-grants/actions.ts#approveGrant': t('admin_approve_grants'),
  'action:admin/access-grants/actions.ts#requestGrant': t('grants_request'),
  'action:admin/access-grants/actions.ts#revokeGrant': t('admin_revoke_grant'),
  'action:admin/alerts/actions.ts#acknowledgeAlert': t('admin_acknowledge_alert'),
  'action:admin/alerts/actions.ts#addChannel': t('admin_add_alert_channel'),
  'action:admin/alerts/actions.ts#deleteChannel': t('admin_delete_alert_channel'),
  'action:admin/alerts/actions.ts#silenceRule': t('admin_silence_alert_rule'),
  'action:admin/alerts/actions.ts#toggleChannel': t('admin_set_alert_channel_enabled'),
  'action:admin/alerts/actions.ts#toggleRule': t('admin_set_alert_rule_enabled'),
  'action:admin/alerts/actions.ts#unsilenceRule': t('admin_unsilence_alert_rule'),
  'action:admin/alerts/actions.ts#updateBudgetThreshold': t('admin_update_budget_threshold'),
  'action:admin/jobs/actions.ts#triggerJob': t('admin_trigger_job'),
  'action:admin/jobs/actions.ts#updateJobConfig': t('admin_update_job_config'),
  'action:admin/model-policy/actions.ts#setAllowedModels': t('admin_set_model_policy'),
  'action:admin/model-policy/actions.ts#setCheapCategories': t('admin_set_model_policy'),
  'action:admin/model-policy/actions.ts#setModelTierOverride': t('admin_set_model_policy'),
  'action:admin/org-roles/actions.ts#setOrgRole': t('admin_set_org_role'),
  'action:admin/retention/actions.ts#setTeamRetention': t('admin_set_team_retention'),
  'action:admin/team-roles/actions.ts#setTeamRole': t('admin_set_team_role'),
  'action:me/sessions/[id]/actions.ts#linkSessionPR': t('me_link_session_pull_request'),
  'action:me/sessions/[id]/actions.ts#lookupShareRecipient': x(
    'the web confirm step before a share; an MCP preview deliberately does not say whose address it is',
  ),
  'action:me/sessions/[id]/actions.ts#revokeShare': t('me_revoke_session_share'),
  'action:me/sessions/[id]/actions.ts#shareSession': t('me_share_session'),
  'action:me/sessions/[id]/actions.ts#submitSessionFeedback': t('me_submit_session_feedback'),
  'action:me/sessions/[id]/actions.ts#unlinkSessionPR': t('me_unlink_session_pull_request'),
  'action:me/settings/connections/actions.ts#revokeConnectionClient': x(
    'managing MCP connections governs the MCP credential itself, so it is web-only',
  ),
  'action:me/settings/connections/actions.ts#revokeConnectionFamily': x(
    'managing MCP connections governs the MCP credential itself, so it is web-only',
  ),
  'action:me/settings/privacy/actions.ts#cancelDeletion': x(
    'withdrawing a deletion request keeps data, and is done on the page that shows the request',
  ),
  'action:me/settings/privacy/actions.ts#savePrivacySettings': t('me_update_privacy_settings'),
  'action:me/settings/profile/actions.ts#saveProfile': {
    note: 'display name only; the email half is virtual:me-email-change',
    tools: ['me_update_profile'],
  },

  // ── pages: public / auth ──────────────────────────────────────────────────
  'page:/': x('landing redirect; no data'),

  // ── pages: admin ──────────────────────────────────────────────────────────
  'page:/admin': t('admin_get_settings'),
  'page:/admin/access-grants': t(
    'admin_get_settings',
    'admin_approve_grants',
    'admin_revoke_grant',
  ),
  'page:/admin/access-grants/new': t('grants_request'),
  'page:/admin/adapters': t('admin_get_settings'),
  'page:/admin/alerts': t(
    'admin_get_settings',
    'admin_set_alert_rule_enabled',
    'admin_update_budget_threshold',
    'admin_acknowledge_alert',
    'admin_silence_alert_rule',
    'admin_unsilence_alert_rule',
    'admin_add_alert_channel',
    'admin_set_alert_channel_enabled',
    'admin_delete_alert_channel',
  ),
  'page:/admin/audit': x('the admin activity log is read in the web UI only'),
  'page:/admin/jobs': t('admin_get_settings', 'admin_update_job_config', 'admin_trigger_job'),
  'page:/admin/model-policy': t('admin_get_settings', 'admin_set_model_policy'),
  'page:/admin/org-roles': t('admin_get_settings', 'admin_set_org_role'),
  'page:/admin/price-tables': t('admin_get_settings'),
  'page:/admin/retention': t('admin_get_settings', 'admin_set_team_retention'),
  'page:/admin/team-roles': t('admin_get_settings', 'admin_set_team_role'),
  'page:/install': x('hook installation instructions and token minting flow'),
  'page:/login': x(CREDENTIAL),

  // ── pages: me ─────────────────────────────────────────────────────────────
  'page:/me': t('me_get_usage_summary', 'me_get_profile'),
  'page:/me/grants': t('grants_list_mine'),
  'page:/me/grants/[id]': x(
    'lists the sessions a person-wide grant opens; no tool lists another person’s sessions by grant',
  ),
  'page:/me/grants/new': t('grants_request'),
  'page:/me/insights': t('me_get_insights'),
  'page:/me/prs': t('me_list_pull_requests'),
  'page:/me/prs/[...pr]': t('me_get_pull_request'),
  'page:/me/report': t('me_get_report'),
  'page:/me/search': t('me_search_transcripts'),
  'page:/me/sessions': t('me_list_sessions'),
  'page:/me/sessions/[id]': t('me_get_session'),
  'page:/me/sessions/[id]/transcript': t('me_get_session_transcript'),
  'page:/me/settings': t('me_get_profile', 'me_get_privacy_settings'),
  'page:/me/settings/audit': t('me_get_audit_log'),
  'page:/me/settings/connections': x(
    'managing MCP connections governs the MCP credential itself, so it is web-only',
  ),
  'page:/me/settings/privacy': t('me_get_privacy_settings', 'me_update_privacy_settings'),
  'page:/me/settings/profile': t('me_get_profile', 'me_update_profile'),
  'page:/me/settings/tokens': {
    note: 'list and revoke only; minting is virtual:hook-token-mint',
    tools: ['me_list_cli_tokens', 'me_revoke_cli_token'],
  },
  'page:/me/trends': t('me_get_trends'),
  'page:/oauth/approve': x(
    'step-up approval page: the human approves a tier-2 write out-of-band, never through MCP',
  ),

  // ── OAuth surfaces served by apps/web for the MCP authorization flow ──
  'page:/oauth/consent': x(OAUTH_PAGE),

  // ── pages: org ────────────────────────────────────────────────────────────
  'page:/org/adoption': t('org_get_metrics'),
  'page:/org/agents': t('org_get_metrics'),
  'page:/org/benchmarks': t('org_get_metrics'),
  'page:/org/dashboard': t('org_get_overview'),
  'page:/org/delivery': t('org_get_metrics'),
  'page:/org/governance': t('org_get_metrics'),
  'page:/org/knowledge': t('org_get_metrics'),
  'page:/org/mcp': t('org_get_metrics'),
  'page:/org/models': t('org_get_metrics', 'org_simulate_model_routing'),
  'page:/org/prompts': t('org_get_metrics'),
  'page:/org/quality': t('org_get_metrics'),
  'page:/org/report': t('org_get_report'),
  'page:/org/roi': t('org_get_metrics'),
  'page:/org/search': t('org_search_sessions', 'org_search_transcripts'),
  'page:/org/security': t('org_get_metrics'),
  'page:/org/sessions/[id]': t('org_get_session'),
  'page:/org/sessions/[id]/transcript': t('org_get_session_transcript'),
  'page:/org/sessions/compare': t('org_compare_sessions'),
  'page:/org/skills': t('org_get_metrics'),
  'page:/org/skills/[kind]/[name]': t('org_get_metrics'),
  'page:/org/teams': t('org_list_teams'),
  'page:/org/tools': t('org_get_metrics'),
  'page:/org/trends': t('org_get_metrics'),

  // ── pages: team ───────────────────────────────────────────────────────────
  'page:/team/[slug]': t('team_get_overview', 'team_list'),
  'page:/team/[slug]/adoption': t('team_get_metrics'),
  'page:/team/[slug]/agents': t('team_get_metrics'),
  'page:/team/[slug]/mcp': t('team_get_metrics'),
  'page:/team/[slug]/member/[login]': t('team_get_member'),
  'page:/team/[slug]/member/[login]/sessions/[id]': t('team_get_session'),
  'page:/team/[slug]/member/[login]/sessions/[id]/transcript': t(
    'team_get_member_session_transcript',
  ),
  'page:/team/[slug]/prs': t('team_get_metrics'),
  'page:/team/[slug]/report': t('team_get_report'),
  'page:/team/[slug]/roster': t('team_get_roster'),
  'page:/team/[slug]/sessions': t('team_list_sessions', 'team_list_active_sessions'),
  'page:/team/[slug]/sessions/[id]': t('team_get_session'),
  'page:/team/[slug]/skills': t('team_get_metrics'),
  'page:/team/[slug]/skills/[kind]/[name]': t('team_get_metrics'),
  'page:/team/[slug]/tools': t('team_get_metrics'),
  'page:/team/[slug]/trends': t('team_get_trends'),

  // ── route handlers ────────────────────────────────────────────────────────
  'route:api/auth/callback/route.ts#GET': x(CREDENTIAL),
  'route:api/auth/device/poll/route.ts#POST': x(CREDENTIAL),
  'route:api/auth/device/start/route.ts#POST': x(CREDENTIAL),
  'route:api/auth/login/route.ts#GET': x(CREDENTIAL),
  'route:api/auth/logout/route.ts#POST': x(CREDENTIAL),
  'route:api/auth/password/route.ts#POST': x(CREDENTIAL),
  'route:api/auth/refresh/route.ts#POST': x(CREDENTIAL),
  'route:api/auth/token/revoke/route.ts#POST': t('me_revoke_cli_token'),
  'route:api/auth/token/route.ts#POST': x(
    'mints a hook token from a password (credential minting is not exposed over MCP)',
  ),
  'route:api/auth/tokens/route.ts#GET': t('me_list_cli_tokens'),
  'route:api/me/delete/route.ts#POST': t('me_request_account_deletion'),
  'route:api/me/export/route.ts#GET': {
    note: 'CSV export replaced by paged listing',
    tools: ['me_list_sessions'],
  },
  'route:api/me/report/route.ts#GET': t('me_get_report'),
  'route:api/me/transcripts/[id]/route.ts#GET': t('me_get_session_transcript'),
  'route:api/org/models/simulate/route.ts#GET': t('org_simulate_model_routing'),
  'route:api/org/report/route.ts#GET': t('org_get_report'),
  'route:api/org/transcripts/[id]/route.ts#GET': t('org_get_session_transcript'),
  'route:api/team/[slug]/member/[login]/transcripts/[id]/route.ts#GET': t(
    'team_get_member_session_transcript',
  ),
  'route:api/team/[slug]/report/route.ts#GET': t('team_get_report'),
  'route:api/team/[slug]/sessions/stream/route.ts#GET': {
    note: 'SSE stream replaced by polling',
    tools: ['team_list_active_sessions'],
  },
  'route:health/route.ts#GET': x('apps/mcp serves its own /health'),
  'route:metrics/route.ts#GET': x('operational metrics endpoint, not a user capability'),
  'route:oauth/approve/decision/route.ts#POST': x(
    'step-up approval decision: must be made by the human in the web session, never through MCP',
  ),
  'route:oauth/consent/decision/route.ts#POST': x(OAUTH_PAGE),

  // ── virtual capabilities (operations inside mapped pages that MCP deliberately lacks) ──
  'virtual:hook-token-mint': x(
    'credential minting: hook tokens are issued only through the browser (listing and revoking are exposed)',
  ),
  'virtual:me-email-change': x('identity change requires web + verification'),
  'virtual:oauth-consent': x(OAUTH_PAGE),
};

/** Every distinct tool name referenced by the manifest. */
export function manifestToolNames(): Set<string> {
  const out = new Set<string>();
  for (const entry of Object.values(CAPABILITY_MANIFEST)) {
    if ('tools' in entry) {
      for (const name of entry.tools) {
        out.add(name);
      }
    }
  }
  return out;
}

/** The ids of capabilities that are deliberately not exposed, with their reasons. */
export function excludedCapabilities(): Array<{ id: string; reason: string }> {
  return Object.entries(CAPABILITY_MANIFEST).flatMap(([id, entry]) =>
    'excluded' in entry ? [{ id, reason: entry.excluded }] : [],
  );
}
