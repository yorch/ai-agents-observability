import {
  listOwnAuditActions,
  listOwnAuditLog,
} from '@ai-agents-observability/queries/me-read-queries';
import { AuditTable } from '@/components/me/AuditTable';
import { Button, ButtonLink, Field, Select } from '@/components/ui';
import { isAuditAction, ownAuditActionOption } from '@/lib/audit-view';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { parsePageParam } from '@/lib/pagination';
import '@/lib/queries-config';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Audit log · Settings' };

export const dynamic = 'force-dynamic';

const PAGE_SIZE = 25;

const DATE_OPTIONS = [
  { days: 7, label: 'Last 7 days' },
  { days: 30, label: 'Last 30 days' },
  { days: null, label: 'All time' },
] as const;

type SearchParams = { action?: string; days?: string; page?: string };

export default async function SettingsAuditPage({
  searchParams,
}: {
  searchParams: Promise<SearchParams>;
}) {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const params = await searchParams;
  const page = parsePageParam(params.page);
  const actionFilter = isAuditAction(params.action) ? params.action : undefined;
  // Only the offered periods: an arbitrary number can fall outside the range of a date.
  const daysFilter = DATE_OPTIONS.find(
    (o) => o.days !== null && String(o.days) === params.days,
  )?.days;
  const since = daysFilter ? daysAgo(daysFilter) : undefined;

  const [{ people, rows, total }, actions] = await Promise.all([
    listOwnAuditLog(user.id, {
      ...(actionFilter ? { action: actionFilter } : {}),
      ...(since ? { since } : {}),
      limit: PAGE_SIZE,
      offset: (page - 1) * PAGE_SIZE,
    }),
    listOwnAuditActions(user.id),
  ]);
  // Only what is in this person's log, so every choice shows something. A linked filter that
  // matches nothing stays visible as the applied one.
  const options = [...new Set([...actions, ...(actionFilter ? [actionFilter] : [])])]
    .map((value) => ({ label: ownAuditActionOption(value), value }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return (
    <div className="space-y-6">
      <div>
        <h2 className="font-display text-lg font-semibold text-text">Audit log</h2>
        <p className="mt-0.5 text-sm text-text-2">
          Who looked at your data, who can open it, and what changed on your account.
        </p>
      </div>

      <form method="GET" className="flex flex-wrap items-end gap-3">
        <Field label="Action" htmlFor="action-filter">
          <Select id="action-filter" name="action" defaultValue={actionFilter ?? ''}>
            <option value="">All actions</option>
            {options.map(({ label, value }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Period" htmlFor="days-filter">
          <Select id="days-filter" name="days" defaultValue={daysFilter?.toString() ?? ''}>
            {DATE_OPTIONS.map((o) => (
              <option key={o.label} value={o.days ?? ''}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
        <Button variant="secondary" type="submit">
          Filter
        </Button>
        {(actionFilter || daysFilter) && (
          <ButtonLink variant="secondary" href="/me/settings/audit">
            Clear
          </ButtonLink>
        )}
      </form>

      <AuditTable
        filtered={Boolean(actionFilter || daysFilter)}
        people={people}
        rows={rows}
        viewerId={user.id}
        total={total}
        currentPage={page}
        hrefFor={(n) => {
          const p = new URLSearchParams();
          if (actionFilter) {
            p.set('action', actionFilter);
          }
          if (daysFilter) {
            p.set('days', String(daysFilter));
          }
          p.set('page', String(n));
          return `?${p.toString()}`;
        }}
      />
    </div>
  );
}
