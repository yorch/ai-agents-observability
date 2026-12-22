import { CONFIGURABLE_JOBS, channelTarget, SENSITIVE_JOBS } from '@ai-agents-observability/actions';
import { getModelPolicyOverrides } from '@ai-agents-observability/queries/model-policy';
import {
  getAdapterHealthData,
  getAlertsAdminData,
  getJobConfigsAndRecentRuns,
  listAccessGrants,
  listTeamRetention,
  listTeamsWithActiveMembers,
  listUsersForOrgRoles,
} from '@ai-agents-observability/queries/page-queries/admin';
import { loadModelPrices } from '@ai-agents-observability/queries/price-source';
import { ADAPTER_AGENT_TYPES, adminGetSettings } from '@ai-agents-observability/schemas';
import { personRef } from '../org/shared';
import {
  asUntrusted,
  defineTool,
  invalidCursor,
  type RegisteredTool,
  type ToolCtx,
} from '../registry';
import { iso, maskTarget } from './shared';

type Cell = number | boolean | null | string | { untrusted: true; value: string };
type Column = {
  key: string;
  label: string;
  unit: 'count' | 'usd' | 'text' | 'date';
};
type Table = { columns: Column[]; rows: Cell[][]; hint?: string };

const u = (v: string | null | undefined): Cell =>
  v === null || v === undefined ? null : asUntrusted(v);
const col = (key: string, unit: Column['unit'] = 'text'): Column => ({
  key,
  label: key.replaceAll('_', ' '),
  unit,
});

/** The `login` and `display_name` cells. A person with neither login nor name shows their email. */
function personCells(p: {
  displayName: string | null;
  email: string | null;
  githubLogin: string | null;
}): [Cell, Cell] {
  const { display_name, login } = personRef('', p);
  return [login, display_name];
}

function grantStatus(
  g: { grantedAt: Date | null; revokedAt: Date | null; expiresAt: Date | null },
  now: Date,
): string {
  if (g.revokedAt) {
    return 'revoked';
  }
  if (!g.grantedAt) {
    return 'pending';
  }
  return g.expiresAt && g.expiresAt <= now ? 'expired' : 'active';
}

async function build(
  ctx: ToolCtx,
  section: (typeof adminGetSettings)['input']['_output']['section'],
  agentFilter: string | undefined,
): Promise<Table> {
  switch (section) {
    case 'grants': {
      const rows = await listAccessGrants();
      return {
        columns: [
          col('grant_id'),
          col('grantee_user_id'),
          col('scope'),
          col('status'),
          col('requested_at', 'date'),
          col('expires_at', 'date'),
          col('target_user_id'),
          col('target_session_id'),
          col('justification'),
        ],
        rows: rows.map((g) => [
          g.id,
          g.granteeUserId,
          g.scope,
          grantStatus(g, ctx.now()),
          iso(g.requestedAt),
          iso(g.expiresAt),
          g.targetUserId,
          g.targetSessionId,
          u(g.justification),
        ]),
      };
    }
    case 'adapters': {
      const d = await getAdapterHealthData();
      const count = (list: { agentType: string; _count: { _all: number } }[], a: string) =>
        list.find((r) => r.agentType === a)?._count._all ?? 0;
      const agents = ADAPTER_AGENT_TYPES.filter((a) => !agentFilter || a === agentFilter);
      return {
        columns: [
          col('agent_type'),
          col('sessions_24h', 'count'),
          col('sessions_7d', 'count'),
          col('crashes_7d', 'count'),
          col('last_seen', 'date'),
          col('versions_30d'),
        ],
        rows: agents.map((a) => {
          const last = d.lastSeenRows.find((r) => r.agentType === a)?._max.startedAt ?? null;
          const versions = d.versionRows
            .filter((v) => v.agent_type === a)
            .slice(0, 5)
            .map((v) => `${v.version ?? 'unknown'} (${String(v.session_count)})`)
            .join(', ');
          return [
            a,
            count(d.counts24h, a),
            count(d.counts7d, a),
            count(d.crashes7d, a),
            iso(last),
            u(versions || null),
          ];
        }),
      };
    }
    case 'alerts': {
      const d = await getAlertsAdminData();
      const rows: Cell[][] = [
        ...d.rules.map((r) => [
          'rule',
          r.id,
          u(r.name),
          u(r.ruleType),
          r.enabled,
          u(`silenced_until=${iso(r.silencedUntil) ?? 'none'} params=${JSON.stringify(r.params)}`),
        ]),
        // Targets are masked: a Slack webhook path IS the credential.
        ...d.channels.map((c) => [
          'channel',
          c.id,
          null,
          u(c.channelType),
          c.enabled,
          u(maskTarget(c.channelType, channelTarget(c.channelType, c.config))),
        ]),
        ...d.history.map((e) => [
          'event',
          String(e.id),
          u(e.rule.name),
          u(e.severity),
          null,
          u(
            `fired=${iso(e.firedAt)} acknowledged=${e.acknowledgedAt ? 'yes' : 'no'} resolved=${e.resolvedAt ? 'yes' : 'no'}`,
          ),
        ]),
      ];
      return {
        columns: [col('kind'), col('id'), col('name'), col('type'), col('enabled'), col('detail')],
        hint: 'Alert channel targets are masked to the host.',
        rows,
      };
    }
    case 'jobs': {
      const { configs, recentRuns } = await getJobConfigsAndRecentRuns();
      return {
        columns: [
          col('job'),
          col('enabled'),
          col('schedule_utc'),
          col('configurable'),
          col('needs_step_up'),
          col('last_status'),
          col('last_run_at', 'date'),
          col('run_requested_at', 'date'),
        ],
        rows: configs.map((c) => {
          const run = recentRuns.find((r) => r.jobName === c.jobName);
          return [
            u(c.jobName),
            c.enabled,
            `${String(c.runHourUtc).padStart(2, '0')}:${String(c.runMinuteUtc).padStart(2, '0')}`,
            CONFIGURABLE_JOBS.has(c.jobName),
            SENSITIVE_JOBS.has(c.jobName),
            u(run?.status ?? null),
            iso(run?.startedAt ?? null),
            iso(c.runRequestedAt),
          ];
        }),
      };
    }
    case 'model_policy': {
      const stored = await getModelPolicyOverrides();
      return {
        columns: [
          col('agent_type'),
          col('allowed_models'),
          col('cheap_categories'),
          col('tier_overrides'),
        ],
        rows: ADAPTER_AGENT_TYPES.filter((a) => !agentFilter || a === agentFilter).map((a) => {
          const p = stored.get(a);
          return [
            a,
            u(p?.allowedModels.join(', ') || null),
            u(p?.cheapCategories.join(', ') || null),
            u(
              p && Object.keys(p.tierOverrides).length > 0 ? JSON.stringify(p.tierOverrides) : null,
            ),
          ];
        }),
      };
    }
    case 'price_tables': {
      const agents = ADAPTER_AGENT_TYPES.filter((a) => !agentFilter || a === agentFilter);
      const rows: Cell[][] = [];
      let missing = 0;
      for (const a of agents) {
        // Service-side fetch to ingest's price table; the user's token is never forwarded.
        const prices = await loadModelPrices(a.toLowerCase());
        if (!prices) {
          missing += 1;
          continue;
        }
        for (const [model, rate] of Object.entries(prices)) {
          rows.push([a, u(model), rate.input_per_mtok, rate.output_per_mtok]);
        }
      }
      return {
        columns: [
          col('agent_type'),
          col('model'),
          col('input_usd_per_mtok', 'usd'),
          col('output_usd_per_mtok', 'usd'),
        ],
        ...(missing > 0 ? { hint: 'A price table was unavailable for some agents.' } : {}),
        rows,
      };
    }
    case 'org_roles': {
      const users = await listUsersForOrgRoles();
      return {
        columns: [col('user_id'), col('login'), col('display_name'), col('org_role')],
        rows: users.map((x) => [x.id, ...personCells(x), x.orgRole]),
      };
    }
    case 'team_roles': {
      const teams = await listTeamsWithActiveMembers();
      return {
        columns: [
          col('team_slug'),
          col('team_name'),
          col('user_id'),
          col('login'),
          col('display_name'),
          col('team_role'),
        ],
        rows: teams.flatMap((t) =>
          t.members.map((m) => [
            u(t.githubSlug),
            u(t.name),
            m.userId,
            ...personCells(m.user),
            m.roleInTeam,
          ]),
        ),
      };
    }
    case 'retention': {
      const teams = await listTeamRetention();
      return {
        columns: [col('team_slug'), col('team_name'), col('retention_days', 'count')],
        rows: teams.map((t) => [u(t.githubSlug), u(t.name), t.retentionDays]),
      };
    }
  }
}

const getSettings = defineTool(adminGetSettings, async (ctx, input) => {
  const table = await build(ctx, input.section, input.agent_type);
  let start = 0;
  if (input.cursor) {
    const at = (await ctx.cursor.decode<{ at: unknown }>(input.cursor)).at;
    if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) {
      throw invalidCursor();
    }
    start = at;
  }
  const end = Math.min(table.rows.length, start + input.limit);
  const next = end < table.rows.length ? await ctx.cursor.encode({ at: end }) : null;
  return {
    next_cursor: next,
    panel: {
      columns: table.columns,
      ...(table.hint ? { hint: table.hint } : {}),
      rows: table.rows.slice(start, end),
      truncated: next !== null,
      view: input.section,
    },
    section: input.section,
  };
});

export const settingsTools: readonly RegisteredTool[] = [getSettings];
