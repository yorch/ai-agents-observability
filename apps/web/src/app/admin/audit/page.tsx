import { personLabel } from '@ai-agents-observability/access';
import {
  ADMIN_AUDIT_ACTIONS,
  ADMIN_AUDIT_GROUPS,
  type AdminAuditGroup,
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
import { auditActionOption, describeAdminAudit } from '@/lib/audit-view';
import { fmtDateTime } from '@/lib/fmt';
import { displayClientName } from '@/lib/oauth-consent';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';
import { intParam, textParam, uuidParam } from '@/lib/route-params';

export const metadata = { title: 'Audit log · Admin' };

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 25;

const GROUPS: { all: string; id: AdminAuditGroup; label: string }[] = [
  { all: 'All admin changes', id: 'changes', label: 'Admin changes' },
  { all: 'All agent connections', id: 'connections', label: 'Agent connections' },
];

export default async function AdminAuditPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requireOrgAdmin();

  const params = await searchParams;
  const action =
    ADMIN_AUDIT_ACTIONS.find((a) => a === params.action) ??
    GROUPS.find((g) => g.id === params.action)?.id;
  const actorId = uuidParam(params.actor);
  const client = textParam(params.client);
  const page = intParam(textParam(params.page)) ?? 1;
  const { actors, clients, people, rows, total } = await listAdminAudit({
    action,
    actorId,
    client,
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
    if (client) {
      query.set('client', client);
    }
    query.set('page', String(p));
    return `/admin/audit?${query}`;
  };

  const filtered = Boolean(action || actorId || client);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Audit log"
        description="Changes made by admins (roles, access grants, retention, jobs, alerts and model policy) and the agent clients people connected, including refused approvals and reused tokens."
      />

      <FilterPanel label="Filter the audit log">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="What" htmlFor="action">
            <Select id="action" name="action" size="sm" defaultValue={action ?? ''}>
              <option value="">Everything</option>
              {GROUPS.map((g) => (
                <optgroup key={g.id} label={g.label}>
                  <option value={g.id}>{g.all}</option>
                  {ADMIN_AUDIT_GROUPS[g.id].map((a) => (
                    <option key={a} value={a}>
                      {auditActionOption(a)}
                    </option>
                  ))}
                </optgroup>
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
          <Field label="Agent client" htmlFor="client">
            <Select id="client" name="client" size="sm" defaultValue={client ?? ''}>
              <option value="">Any, or none</option>
              {clients.map((name) => (
                <option key={name} value={name}>
                  {displayClientName(name)}
                </option>
              ))}
            </Select>
          </Field>
          <Button size="sm" type="submit">
            Apply
          </Button>
          {filtered && (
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
            : filtered
              ? 'No entries match these filters.'
              : 'No admin changes or agent connections recorded yet.'}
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
            {rows.map((row) => {
              const view = describeAdminAudit(row, people);
              return (
                <Row key={row.id}>
                  <Cell className="whitespace-nowrap text-text-2">{fmtDateTime(row.ts)}</Cell>
                  <Cell className="text-text">
                    {view.who}
                    {view.via && (
                      <p className="text-xs text-text-3">via {displayClientName(view.via)}</p>
                    )}
                  </Cell>
                  <Cell className="text-text-2">{view.what}</Cell>
                  <Cell className="text-xs text-text-2">{view.about}</Cell>
                  <Cell className="max-w-md break-words text-xs text-text-2">
                    {view.details ?? '—'}
                  </Cell>
                </Row>
              );
            })}
          </Table>
        </Card>
      )}
      <Pagination page={page} pageSize={PAGE_SIZE} total={total} hrefFor={hrefFor} />
    </div>
  );
}
