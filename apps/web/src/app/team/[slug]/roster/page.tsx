import Link from 'next/link';
import { PageHeader, teamPopulation } from '@/components/team-org/PageHeader';
import { TeamOverlapNote } from '@/components/team-org/TeamOverlapNote';
import { Card, Cell, EmptyState, Row, Table } from '@/components/ui';
import { AuditAction, writeAuditLog } from '@/lib/audit';
import { fmtUsd } from '@/lib/fmt';
import { teamTitle } from '@/lib/page-title';
import { requireTeamLead } from '@/lib/roles';
import { pageParams } from '@/lib/route-params';
import { teamHref } from '@/lib/team-path';
import { getTeamRoster } from '@/lib/team-queries';
import { daysAgo } from '@/lib/time';

export function generateMetadata({ params }: { params: Promise<{ slug: string }> }) {
  return teamTitle(params, 'Roster');
}

export const dynamic = 'force-dynamic';

const ROLE_LABEL: Record<string, string> = {
  lead: 'Lead',
  maintainer: 'Maintainer',
  member: 'Member',
};

export default async function TeamRosterPage({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ range?: string }>;
}) {
  const { slug } = await pageParams(params);
  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;

  const { teamId, teamName, user } = await requireTeamLead(slug);

  const since = daysAgo(range);

  // Audit write is fire-and-forget per P3-005: never throws, errors logged to stderr.
  void writeAuditLog({
    action: AuditAction.EXPORT_TEAM,
    actorUserId: user.id,
    targetTeamId: teamId,
  });
  const members = await getTeamRoster(teamId, since);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb={teamName}
        description="The people on the team, with the activity they share"
        population={teamPopulation(members.filter((m) => m.canViewStats).length, members.length)}
        range={range}
        title="Roster"
      />

      {members.length === 0 ? (
        <EmptyState>No members in this team yet.</EmptyState>
      ) : (
        <Card>
          <Table
            columns={[
              { label: 'Member' },
              { label: 'Role' },
              { align: 'right', label: 'Sessions' },
              { align: 'right', label: 'Cost' },
            ]}
          >
            {members.map((m) => {
              // githubLogin is nullable (password-auth users); the member route is
              // keyed on it, so no login means no link and no "@" line.
              const name =
                m.displayName ?? (m.githubLogin ? `@${m.githubLogin}` : 'Unknown member');
              return (
                <Row key={m.userId}>
                  <Cell>
                    <div className="flex items-center gap-3">
                      <div>
                        {m.canViewStats && m.githubLogin ? (
                          <Link
                            href={teamHref(slug, 'member', m.githubLogin)}
                            className="font-medium text-text hover:text-text-2"
                          >
                            {name}
                          </Link>
                        ) : (
                          <p className="font-medium text-text">{name}</p>
                        )}
                        {m.displayName && m.githubLogin && (
                          <p className="text-xs text-text-3">@{m.githubLogin}</p>
                        )}
                      </div>
                    </div>
                  </Cell>
                  <Cell>
                    <span className="inline-flex items-center rounded-full border border-border bg-surface px-2 py-0.5 text-xs text-text-2">
                      {ROLE_LABEL[m.role] ?? m.role}
                    </span>
                  </Cell>
                  {m.canViewStats ? (
                    <>
                      <Cell num className="text-text-2">
                        {m.sessionCount ?? 0}
                      </Cell>
                      <Cell num className="text-text-2">
                        {fmtUsd(m.totalCostUsd ?? 0)}
                      </Cell>
                    </>
                  ) : (
                    <Cell colSpan={2} num className="text-xs text-text-3 italic">
                      not shared
                    </Cell>
                  )}
                </Row>
              );
            })}
          </Table>
        </Card>
      )}

      <TeamOverlapNote />
      <p className="text-xs text-text-3">
        Members who do not share activity with the team are shown without numbers.{' '}
        <Link href="/me/settings/privacy" className="underline hover:text-text-2">
          Manage your own privacy settings.
        </Link>
      </p>
    </div>
  );
}
