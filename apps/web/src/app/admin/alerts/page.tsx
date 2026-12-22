import {
  channelTarget,
  classifyAlertMutation,
  redactChannelTarget,
} from '@ai-agents-observability/actions';
import { getAlertsAdminData } from '@ai-agents-observability/queries/page-queries/admin';
import {
  type AlertRuleType,
  alertAuditPath,
  BUDGET_THRESHOLD_WINDOW_DAYS,
  parseBudgetThresholdParams,
} from '@ai-agents-observability/schemas';
import Link from 'next/link';
import {
  ActionForm,
  Badge,
  Button,
  Cell,
  ConfirmButton,
  Field,
  Input,
  PageHeader,
  Row,
  Select,
  Table,
} from '@/components/ui';
import { RULE_DESCRIPTIONS } from '@/lib/admin-descriptions';
import { fmtDateTime } from '@/lib/fmt';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';
import {
  acknowledgeAlert,
  addChannel,
  deleteChannel,
  silenceRule,
  toggleChannel,
  toggleRule,
  unsilenceRule,
  updateBudgetThreshold,
} from './actions';

export const metadata = { title: 'Alerts · Admin' };

export const dynamic = 'force-dynamic';

const RULE_TYPE_LABEL: Record<AlertRuleType, string> = {
  autonomy_surge: 'Autonomy surge',
  budget_threshold: 'Budget threshold',
  disallowed_model: 'Disallowed model',
  high_error_rate: 'High error rate',
  mcp_stepup_denied_burst: 'MCP step-up denied burst',
  mcp_token_reuse: 'MCP token reuse',
  routing_waste: 'Routing waste',
  secret_exposure: 'Secret exposure',
  spend_spike: 'Spend spike',
  team_spend_spike: 'Team spend spike',
  unknown_model_surge: 'Unknown model surge',
};

const CHANNEL_TYPE_LABEL: Record<string, string> = {
  email: 'Email',
  slack_webhook: 'Slack webhook',
  webhook: 'Webhook',
};

/**
 * Where a channel delivers: the address, or a webhook's host and the last characters of its URL.
 * The path of a webhook is usually its secret, so the rest of it is never shown.
 */
function channelDestination(channelType: string, config: unknown): string {
  const target = channelTarget(channelType, config);
  const shown = redactChannelTarget(channelType, target);
  return channelType === 'email' || target === null || target.length < shown.length + 20
    ? shown
    : `${shown}/…${target.slice(-4)}`;
}

export default async function AlertsAdminPage() {
  await requireOrgAdmin();

  const { channels, failures, history, rules } = await getAlertsAdminData();

  return (
    <div className="space-y-8">
      <PageHeader
        breadcrumb="Admin"
        title="Alerts"
        description="Rules, notification channels, and history. Notifications carry aggregate signals only — never session ids, user handles, or transcript content."
      />

      {/* Rules */}
      <section className="space-y-2">
        <h2 className="text-sm font-medium text-text">Rules</h2>
        <div className="space-y-2">
          {rules.map((r) => {
            const isBudget = r.ruleType === 'budget_threshold';
            const budgetParams = isBudget ? parseBudgetThresholdParams(r.params) : null;
            const budgetUsd = budgetParams?.budgetUsd;
            const windowDays = budgetParams?.windowDays ?? BUDGET_THRESHOLD_WINDOW_DAYS;
            const silenced = r.silencedUntil != null && new Date(r.silencedUntil) > new Date();
            const confirmDisable =
              r.enabled &&
              classifyAlertMutation({
                enabled: false,
                kind: 'rule_enable',
                ruleType: r.ruleType,
              }) === 2;
            const confirmSilence =
              classifyAlertMutation({ kind: 'rule_silence', ruleType: r.ruleType }) === 2;
            return (
              <div
                key={r.id}
                className="space-y-2 rounded-md border border-border bg-surface px-3 py-2 text-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>
                    {r.name}{' '}
                    <span className="text-text-3">
                      ({RULE_TYPE_LABEL[r.ruleType as AlertRuleType] ?? r.ruleType})
                    </span>{' '}
                    <Badge tone={r.enabled ? 'good' : 'neutral'}>
                      {r.enabled ? 'Enabled' : 'Disabled'}
                    </Badge>
                    {silenced && r.silencedUntil && (
                      <span className="ml-2 text-warn">
                        · silenced until {fmtDateTime(new Date(r.silencedUntil))} UTC
                      </span>
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    {silenced ? (
                      <ActionForm action={unsilenceRule}>
                        <input type="hidden" name="id" value={r.id} />
                        <Button variant="secondary" size="sm" type="submit">
                          Unsilence
                        </Button>
                      </ActionForm>
                    ) : (
                      <ActionForm
                        action={silenceRule}
                        className="flex flex-wrap items-center gap-1"
                      >
                        <input type="hidden" name="id" value={r.id} />
                        <Select
                          size="sm"
                          name="hours"
                          defaultValue="4"
                          aria-label={`Silence ${r.name} for`}
                        >
                          <option value="1">1h</option>
                          <option value="4">4h</option>
                          <option value="24">24h</option>
                          <option value="72">72h</option>
                        </Select>
                        {confirmSilence ? (
                          <ConfirmButton
                            variant="secondary"
                            size="sm"
                            confirmMessage={`Silence "${r.name}"? It is a security alert and sends nothing while silenced.`}
                          >
                            Silence
                          </ConfirmButton>
                        ) : (
                          <Button variant="secondary" size="sm" type="submit">
                            Silence
                          </Button>
                        )}
                      </ActionForm>
                    )}
                    <ActionForm action={toggleRule}>
                      <input type="hidden" name="id" value={r.id} />
                      <input type="hidden" name="enabled" value={(!r.enabled).toString()} />
                      {confirmDisable ? (
                        <ConfirmButton
                          size="sm"
                          variant="secondary"
                          confirmMessage={`Disable "${r.name}"? It is a security alert and will not fire while disabled.`}
                        >
                          Disable
                        </ConfirmButton>
                      ) : (
                        <Button type="submit" size="sm" variant="secondary">
                          {r.enabled ? 'Disable' : 'Enable'}
                        </Button>
                      )}
                    </ActionForm>
                  </div>
                </div>
                <p className="text-xs text-text-3">
                  {RULE_DESCRIPTIONS[r.ruleType as AlertRuleType]}
                  {alertAuditPath(r.ruleType) && (
                    <>
                      {' '}
                      <Link
                        href={alertAuditPath(r.ruleType) ?? ''}
                        className="text-accent underline underline-offset-2"
                      >
                        See who and which client in the audit log
                      </Link>
                    </>
                  )}
                </p>
                {isBudget && (
                  <ActionForm
                    action={updateBudgetThreshold}
                    className="flex flex-wrap items-end gap-2"
                  >
                    <input type="hidden" name="id" value={r.id} />
                    <Field label="Budget (USD)" htmlFor={`budget-${r.id}`} className="w-32">
                      <Input
                        size="sm"
                        id={`budget-${r.id}`}
                        name="budgetUsd"
                        type="number"
                        min="1"
                        step="0.01"
                        defaultValue={budgetUsd ?? ''}
                        placeholder="e.g. 5000"
                      />
                    </Field>
                    <Field label="Window (days)" htmlFor={`window-${r.id}`} className="w-24">
                      <Input
                        size="sm"
                        id={`window-${r.id}`}
                        name="windowDays"
                        type="number"
                        min="1"
                        step="1"
                        defaultValue={windowDays}
                      />
                    </Field>
                    <Button variant="secondary" size="sm" type="submit">
                      Save budget
                    </Button>
                    {budgetUsd === undefined && (
                      <span className="text-xs text-warn">Set a budget to activate this rule.</span>
                    )}
                  </ActionForm>
                )}
              </div>
            );
          })}
        </div>
      </section>

      {/* Channels */}
      <section className="space-y-2">
        <h2 className="text-sm font-medium text-text">Channels</h2>
        {channels.length === 0 && (
          <p className="text-sm text-text-3">
            No channels yet. Alerts are recorded but sent nowhere.
          </p>
        )}
        {channels.map((c) => {
          const type = CHANNEL_TYPE_LABEL[c.channelType] ?? c.channelType;
          const destination = channelDestination(c.channelType, c.config);
          return (
            <div
              key={c.id}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-surface px-3 py-2 text-sm"
            >
              <span className="break-all">
                {type} <span className="font-mono text-xs text-text-2">{destination}</span>{' '}
                <span className="text-text-3">{c.enabled ? '' : '(disabled)'}</span>
              </span>
              <div className="flex gap-2">
                <ActionForm action={toggleChannel}>
                  <input type="hidden" name="id" value={c.id} />
                  <input type="hidden" name="enabled" value={(!c.enabled).toString()} />
                  {c.enabled ? (
                    <ConfirmButton
                      variant="secondary"
                      size="sm"
                      confirmMessage={`Disable ${type} ${destination}? Alerts stop going there.`}
                    >
                      Disable
                    </ConfirmButton>
                  ) : (
                    <Button variant="secondary" size="sm" type="submit">
                      Enable
                    </Button>
                  )}
                </ActionForm>
                <ActionForm action={deleteChannel}>
                  <input type="hidden" name="id" value={c.id} />
                  <ConfirmButton
                    size="sm"
                    confirmMessage={`Remove ${type} ${destination}? Alerts stop going there.`}
                  >
                    Remove
                  </ConfirmButton>
                </ActionForm>
              </div>
            </div>
          );
        })}
        <ActionForm
          action={addChannel}
          className="flex flex-wrap items-end gap-2 pt-2"
          resetOnSuccess
        >
          <Select size="sm" name="channelType" defaultValue="webhook" aria-label="Channel type">
            <option value="webhook">Webhook</option>
            <option value="slack_webhook">Slack webhook</option>
            <option value="email">Email</option>
          </Select>
          <Input
            size="sm"
            name="target"
            placeholder="https://… or email@…"
            aria-label="Channel target"
            className="min-w-64 flex-1"
          />
          <Button size="sm" type="submit">
            Add channel
          </Button>
        </ActionForm>
      </section>

      {/* Recent delivery failures */}
      {failures.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-medium text-warn">Recent delivery failures</h2>
          {failures.map((f) => (
            <p key={f.id.toString()} className="text-xs text-text-2">
              {fmtDateTime(new Date(f.attemptedAt))} UTC ·{' '}
              {CHANNEL_TYPE_LABEL[f.channelType] ?? f.channelType} · {f.error}
            </p>
          ))}
        </section>
      )}

      {/* History (aggregate only) */}
      <section className="space-y-2">
        <h2 className="text-sm font-medium text-text">History</h2>
        {history.length === 0 ? (
          <p className="text-sm text-text-3">No alerts have fired.</p>
        ) : (
          <Table
            columns={[
              { label: 'Rule' },
              { label: 'Severity' },
              { label: 'Fired' },
              { label: 'Resolved' },
              { label: 'Status' },
            ]}
          >
            {history.map((e) => (
              <Row key={e.id.toString()}>
                <Cell>{e.rule.name}</Cell>
                <Cell>{e.severity}</Cell>
                <Cell className="text-text-2">{fmtDateTime(new Date(e.firedAt))} UTC</Cell>
                <Cell className="text-text-2">
                  {e.resolvedAt ? `${fmtDateTime(new Date(e.resolvedAt))} UTC` : '—'}
                </Cell>
                <Cell>
                  {e.acknowledgedAt ? (
                    <span className="text-text-3">acknowledged</span>
                  ) : e.resolvedAt ? (
                    <span className="text-text-3">—</span>
                  ) : (
                    <ActionForm action={acknowledgeAlert}>
                      <input type="hidden" name="id" value={e.id.toString()} />
                      <Button variant="secondary" size="sm" type="submit">
                        Acknowledge
                      </Button>
                    </ActionForm>
                  )}
                </Cell>
              </Row>
            ))}
          </Table>
        )}
      </section>
    </div>
  );
}
