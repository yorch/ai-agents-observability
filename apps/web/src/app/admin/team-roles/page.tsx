import { personLabel } from '@ai-agents-observability/access';
import { TeamRole } from '@ai-agents-observability/db';
import { listTeamsWithActiveMembers } from '@ai-agents-observability/queries/page-queries/admin';
import {
  ActionForm,
  Badge,
  Button,
  Card,
  CardEmpty,
  ConfirmButton,
  PageHeader,
} from '@/components/ui';
import { cx } from '@/components/ui/cx';
import '@/lib/queries-config';
import { LEAD_ROLES, requireOrgAdmin } from '@/lib/roles';

import { PersonDetail } from '../PersonDetail';
import { setTeamRole } from './actions';

export const dynamic = 'force-dynamic';

const TEAM_ROLE_LABEL: Record<TeamRole, { description: string; label: string }> = {
  [TeamRole.MEMBER]: {
    description: 'Contributes to the team. Cannot open team views.',
    label: 'Member',
  },
  [TeamRole.LEAD]: {
    description: "Can view the team's sessions and cost.",
    label: 'Lead',
  },
  [TeamRole.MAINTAINER]: {
    description: 'Same access as a lead.',
    label: 'Maintainer',
  },
};

export default async function TeamRolesAdminPage() {
  await requireOrgAdmin();

  const teams = await listTeamsWithActiveMembers();

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Admin"
        title="Team roles"
        description="Grant or revoke team-lead access. Access is assigned explicitly here — it is never inferred from GitHub team roles."
      />

      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-[max-content_1fr]">
        {Object.values(TeamRole).map((r) => (
          <div key={r} className="contents">
            <dt className="font-medium text-text">{TEAM_ROLE_LABEL[r].label}</dt>
            <dd className="text-text-2">{TEAM_ROLE_LABEL[r].description}</dd>
          </div>
        ))}
      </dl>

      {teams.length === 0 && (
        <p className="text-sm text-text-3">
          No teams yet. Teams come from GitHub sign-in or team sync.
        </p>
      )}

      <div className="space-y-8">
        {teams.map((team) => (
          <section key={team.id} className="space-y-2">
            <h2 className="text-sm font-medium text-text">
              {team.name} <span className="text-text-3">{team.githubSlug}</span>
            </h2>
            {team.members.length === 0 ? (
              <Card>
                <CardEmpty>No active members.</CardEmpty>
              </Card>
            ) : (
              <Card flush>
                <ul className="divide-y divide-border-subtle">
                  {team.members.map((m) => {
                    const isLead = LEAD_ROLES.includes(m.roleInTeam);
                    const name = personLabel(m.user);
                    const deactivated = m.user.deactivatedAt !== null;
                    return (
                      <li
                        key={m.userId}
                        className="flex items-center justify-between gap-4 px-4 py-2.5 text-sm"
                      >
                        <div className="flex items-center gap-3">
                          <span className="text-text">
                            {name} <PersonDetail user={m.user} />
                          </span>
                          <span
                            className={cx(
                              'rounded px-1.5 py-0.5 text-xs',
                              isLead ? 'bg-accent-soft text-accent' : 'bg-surface-2 text-text-3',
                            )}
                          >
                            {TEAM_ROLE_LABEL[m.roleInTeam].label}
                          </span>
                          {deactivated && <Badge tone="neutral">deactivated</Badge>}
                        </div>
                        {(isLead || !deactivated) && (
                          <ActionForm action={setTeamRole}>
                            <input type="hidden" name="teamId" value={team.id} />
                            <input type="hidden" name="userId" value={m.userId} />
                            <input type="hidden" name="role" value={isLead ? 'MEMBER' : 'LEAD'} />
                            {isLead ? (
                              <ConfirmButton
                                size="sm"
                                confirmMessage={`Revoke team-lead access for ${name}? They immediately lose the team views.`}
                              >
                                Revoke lead
                              </ConfirmButton>
                            ) : (
                              <Button variant="secondary" size="sm" type="submit">
                                Make lead
                              </Button>
                            )}
                          </ActionForm>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </Card>
            )}
          </section>
        ))}
      </div>
    </div>
  );
}
