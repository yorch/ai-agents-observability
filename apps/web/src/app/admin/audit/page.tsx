import { personLabel } from '@ai-agents-observability/access';
import {
  ADMIN_AUDIT_ACTIONS,
  type AdminAuditAction,
  listAdminAudit,
} from '@ai-agents-observability/queries/page-queries/admin-ops';
import {
  Button,
  ButtonLink,
  Card,
  Cell,
  EmptyState,
  Field,
  FilterPanel,
  PageHeader,
  Pagination,
  Row,
  Select,
  Table,
} from '@/components/ui';
import { fmtDateTime } from '@/lib/fmt';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';
import { intParam, textParam, uuidParam } from '@/lib/route-params';

export const metadata = { title: 'Audit log · Admin' };

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 25;

const ACTION_LABELS: Record<AdminAuditAction, string> = {
  ADMIN_JOB_CONFIG_CHANGED: 'Job schedule changed',
  ADMIN_JOB_TRIGGERED: 'Job run requested',
  ALERT_ACKNOWLEDGED: 'Alert acknowledged',
  ALERT_CHANNEL_CHANGED: 'Alert channel changed',
  ALERT_RULE_CHANGED: 'Alert rule changed',
  ALERT_SILENCED: 'Alert rule silenced',
  GRANT_APPROVED: 'Access approved',
  GRANT_DENIED: 'Access refused',
  GRANT_REQUESTED: 'Access requested',
  GRANT_REVOKED: 'Access revoked',
  MODEL_POLICY_CHANGED: 'Model policy changed',
  RETENTION_OVERRIDE_CHANGED: 'Retention changed',
  ROLE_GRANT: 'Role changed',
};

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireOrgAdmin();

  const params = await searchParams;
  const action = ADMIN_AUDIT_ACTIONS.find((a) => a === params.action);
  const actorId = uuidParam(params.actor);
  const page = intParam(textParam(params.page)) ?? 1;
  const { actors, rows, total } = await listAdminAudit({
    action,
    actorId,
    page,
    pageSize: PAGE_SIZE,
  });

  const hrefFor = (p: number) => {
    const query = new URLSearchParams();
    if (action) {
      query.set('action', action);
    }
    if (actorId) {
      query.set('actor', actorId);
    }
    query.set('page', String(p));
    return `/admin/audit?${query}`;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Audit log"
        description="Changes made by admins: roles, access grants, retention, jobs, alerts and model policy."
      />

      <FilterPanel label="Filter the audit log">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="What" htmlFor="action">
            <Select id="action" name="action" size="sm" defaultValue={action ?? ''}>
              <option value="">Everything</option>
              {ADMIN_AUDIT_ACTIONS.map((a) => (
                <option key={a} value={a}>
                  {ACTION_LABELS[a]}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Who" htmlFor="actor">
            <Select id="actor" name="actor" size="sm" defaultValue={actorId ?? ''}>
              <option value="">Anyone</option>
              {actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {personLabel(a)}
                </option>
              ))}
            </Select>
          </Field>
          <Button size="sm" type="submit">
            Apply
          </Button>
          {(action || actorId) && (
            <ButtonLink size="sm" variant="secondary" href="/admin/audit">
              Clear filters
            </ButtonLink>
          )}
        </div>
      </FilterPanel>

      {rows.length === 0 ? (
        <EmptyState>
          {total > 0
            ? 'Nothing on this page.'
            : action || actorId
              ? 'No entries match these filters.'
              : 'No admin changes recorded yet.'}
        </EmptyState>
      ) : (
        <Card>
          <Table
            columns={[
              { label: 'When (UTC)' },
              { label: 'Who' },
              { label: 'What' },
              { label: 'About' },
              { label: 'Details (before and after)' },
            ]}
          >
            {rows.map((row) => (
              <Row key={row.id.toString()}>
                <Cell className="whitespace-nowrap text-text-2">{fmtDateTime(row.ts)}</Cell>
                <Cell className="text-text">
                  {row.actor
                    ? personLabel(row.actor)
                    : row.action === 'ADMIN_JOB_TRIGGERED'
                      ? 'Ingest admin API'
                      : 'System'}
                </Cell>
                <Cell className="text-text-2">{ACTION_LABELS[row.action as AdminAuditAction]}</Cell>
                <Cell className="text-xs text-text-2">
                  {row.targetUser
                    ? personLabel(row.targetUser)
                    : row.targetSessionId
                      ? `session ${row.targetSessionId.slice(0, 8)}`
                      : null}
                  {row.targetTeam && <span className="block">team {row.targetTeam.name}</span>}
                  {!row.targetUser && !row.targetSessionId && !row.targetTeam && '—'}
                </Cell>
                <Cell className="max-w-md break-words text-xs text-text-2">
                  {row.justification ?? '—'}
                </Cell>
              </Row>
            ))}
          </Table>
        </Card>
      )}
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={hrefFor} />
    </div>
  );
}
