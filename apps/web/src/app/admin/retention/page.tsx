import { listTeamRetention } from '@ai-agents-observability/queries/page-queries/admin';
import { NoTeams } from '@/components/NoTeams';
import { ActionForm, Button, Cell, Input, PageHeader, Row, Table } from '@/components/ui';
import { getConfig } from '@/lib/config';
import '@/lib/queries-config';
import { requireOrgAdmin } from '@/lib/roles';
import { setTeamRetention } from './actions';

export const metadata = { title: 'Retention · Admin' };

export const dynamic = 'force-dynamic';

export default async function RetentionAdminPage() {
  await requireOrgAdmin();

  const { orgMaxRetentionDays: maxDays, transcriptRetentionDays: defaultDays } = getConfig();
  const teams = await listTeamRetention();
  // As in the sweep: 0 means retention is off, and only when no team override applies.
  const effective = (override: number | null) => {
    const days = override || defaultDays;
    return days === 0 ? 'Kept' : `${Math.min(days, maxDays)}d`;
  };

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Transcript retention"
        description={`Per-team transcript retention overrides. Blank = global default (${defaultDays === 0 ? 'transcripts are kept' : `${defaultDays} days`}). Overrides are clamped to the org maximum (${maxDays} days). A team's setting applies to people whose primary team it is. Older transcripts are deleted permanently by the nightly sweep-retention job. Changes are audited.`}
      />

      {teams.length === 0 ? (
        <NoTeams />
      ) : (
        <Table
          columns={[
            { label: 'Team' },
            { align: 'right', label: 'Override (days)' },
            { align: 'right', label: 'Effective' },
            { label: '' },
          ]}
        >
          {teams.map((team) => (
            <Row key={team.id}>
              <Cell>
                {team.name} <span className="text-text-3">{team.githubSlug}</span>
              </Cell>
              <Cell num>
                <ActionForm
                  action={setTeamRetention}
                  className="inline-flex flex-wrap items-center justify-end gap-2"
                >
                  <input type="hidden" name="teamId" value={team.id} />
                  <Input
                    size="sm"
                    type="number"
                    name="retentionDays"
                    min={1}
                    max={maxDays}
                    defaultValue={team.retentionDays ?? ''}
                    placeholder={`${defaultDays}`}
                    aria-label={`Retention override for ${team.name}`}
                    className="w-24 text-right"
                  />
                  <Button size="sm" type="submit">
                    Save
                  </Button>
                </ActionForm>
              </Cell>
              <Cell num className="text-text-2">
                {effective(team.retentionDays)}
                {team.retentionDays === null && <span className="ml-1 text-text-3">(default)</span>}
              </Cell>
              <Cell></Cell>
            </Row>
          ))}
        </Table>
      )}
    </div>
  );
}
