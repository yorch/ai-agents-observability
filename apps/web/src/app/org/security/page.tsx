import { getSecurityAuditCounts } from '@ai-agents-observability/queries/page-queries/org';
import { agentDisplayName } from '@ai-agents-observability/schemas';
import { HeldRows, HeldStat, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Badge, type BadgeTone, Card, CardEmpty, Cell, Row, Stat, Table } from '@/components/ui';
import { fmtBytes, fmtDayShort } from '@/lib/fmt';
import { orgViewIsHidden } from '@/lib/org-queries';
import '@/lib/queries-config';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import {
  type CategoryExposureRow,
  getCategoryExposure,
  getEgressServers,
  getLargeOutputEvents,
  getRecentSecretExposures,
  getRedactionExposure,
  getRepoExposure,
} from '@/lib/security-queries';
import { held, shownRows } from '@/lib/small-groups';
import { daysAgo } from '@/lib/time';
import { TOOL_CATEGORY_META } from '@/lib/tool-category-labels';

export const metadata = { title: 'Security · Org' };

export const dynamic = 'force-dynamic';

// Security & compliance posture (Tier 2). An aggregate, visibility-scoped view of
// the AI-agent data-flow surface the platform already captures: powerful tool
// categories and where they ran, external services reached via MCP, unusually
// large data movements, and the privileged-access audit trail. No individual
// developer's activity is exposed — every event query is scoped to org-metadata
// sharers, and drill-downs go through the standard audited session paths.

const CATEGORY_META = TOOL_CATEGORY_META;

const RISK_TONE: Record<string, BadgeTone> = {
  high: 'crit',
  low: 'neutral',
  med: 'warn',
};

// Keyed by the redaction rule names persisted in sessions.redaction_flags (see
// packages/redaction) — kebab-case, not the snake_case these labels once used
// (which never matched, so the table fell back to raw class names).
const REDACTION_CLASS_LABELS: Record<string, string> = {
  'aws-access-key': 'AWS access key',
  'aws-secret-key': 'AWS secret key',
  'connection-string': 'Connection string',
  email: 'Email address',
  'env-secret': 'Generic secret / .env',
  'generic-api-key': 'Generic API key',
  'git-remote-url': 'URL credentials',
  'github-token': 'GitHub token',
  'high-entropy-secret': 'High-entropy secret',
  jwt: 'JWT',
  'private-key': 'Private key',
  'slack-token': 'Slack token',
};

export default async function OrgSecurityPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 30) as 7 | 30 | 90;
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);
  if (await orgViewIsHidden(since, canView)) {
    return <HiddenOrgView range={range} title="Security" />;
  }

  const [categories, repoExposure, egress, largeOutputs, redaction, recentExposures, auditCounts] =
    await Promise.all([
      getCategoryExposure(since, canView),
      getRepoExposure(since, canView),
      getEgressServers(since, canView),
      getLargeOutputEvents(since, canView),
      getRedactionExposure(since, canView),
      getRecentSecretExposures(since, canView),
      getSecurityAuditCounts(since),
    ]);
  const { exports, sessionViews, transcriptViews } = auditCounts;

  const isHighRisk = (category: string) => CATEGORY_META[category]?.risk === 'high';
  // Which categories are hidden is known, so the figure is only marked for one of its own.
  const highRisk = held(
    shownRows(categories).filter((c) => isHighRisk(c.category)),
    categories.hidden?.names.some(isHighRisk) ? categories.hidden : undefined,
  );
  const highRiskCalls = shownRows(highRisk).reduce((s, c) => s + c.totalCalls, 0);
  const totalEgressCalls = shownRows(egress).reduce((s, e) => s + e.totalCalls, 0);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="What access agents used, and where data could go. Counts only, no content"
        range={range}
        title="Security"
      />

      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <HeldStat
          label="High-risk tool calls"
          noun="category"
          rows={highRisk}
          value={() => highRiskCalls.toLocaleString()}
          sub="code execution + network"
          accent={() => (highRiskCalls > 0 ? 'warn' : undefined)}
        />
        <HeldStat
          label="External services (MCP)"
          noun="server"
          rows={egress}
          value={(shown) => shown.length.toString()}
          sub={`${totalEgressCalls.toLocaleString()} calls`}
        />
        <Stat
          label="Privileged views"
          value={(transcriptViews + sessionViews).toLocaleString()}
          sub={`${transcriptViews} transcript · ${sessionViews} session`}
        />
        <Stat label="Team roster views" value={exports.toLocaleString()} sub="web + MCP" />
      </div>

      {/* Tool-category exposure */}
      <Card
        title="Tool-category exposure"
        caption="What kinds of access agents used, and how widely. Includes calls that start a subagent; leaves out calls with no category."
        contentClassName="space-y-3"
      >
        <HeldRows
          empty={<CardEmpty>No tool activity in this period.</CardEmpty>}
          noun="category"
          rows={categories}
        >
          {(shown) => <CategoryTable rows={shown} />}
        </HeldRows>
      </Card>

      {/* Per-repo exposure */}
      <Card
        title="Exposure by repo"
        caption="Repos with the most code execution and network calls. Start a review of data exposure here."
        contentClassName="space-y-3"
      >
        <HeldRows
          empty={<CardEmpty>No exec/web/write activity in this period.</CardEmpty>}
          noun="repo"
          rows={repoExposure}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Repo' },
                { align: 'right', label: 'Exec' },
                { align: 'right', label: 'Network' },
                { align: 'right', label: 'Writes' },
              ]}
            >
              {shown.map((r) => (
                <Row key={r.repoName}>
                  <Cell className="text-xs text-text">{r.repoName}</Cell>
                  <Cell num className="text-text">
                    {r.execCalls.toLocaleString()}
                  </Cell>
                  <Cell num className="text-text">
                    {r.webCalls.toLocaleString()}
                  </Cell>
                  <Cell num className="text-text-2">
                    {r.writeCalls.toLocaleString()}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </Card>

      {/* External egress */}
      <Card
        title="External egress (MCP servers)"
        caption="Every MCP server is a service outside the agent that data can go to."
        contentClassName="space-y-3"
      >
        <HeldRows
          empty={<CardEmpty>No MCP calls in this period.</CardEmpty>}
          noun="server"
          rows={egress}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Server' },
                { align: 'right', label: 'Calls' },
                { align: 'right', label: 'Developers' },
                { align: 'right', label: 'Repos' },
                { align: 'right', label: 'Data out' },
              ]}
            >
              {shown.map((e) => (
                <Row key={e.server}>
                  <Cell className="text-xs text-text">{e.server}</Cell>
                  <Cell num className="text-text-2">
                    {e.totalCalls.toLocaleString()}
                  </Cell>
                  <Cell num className="text-text-2">
                    {e.distinctUsers}
                  </Cell>
                  <Cell num className="text-text-2">
                    {e.distinctRepos}
                  </Cell>
                  <Cell num className="text-text-2">
                    {fmtBytes(e.totalOutputBytes)}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </Card>

      {/* Secret exposure by class */}
      <Card
        title="Secret exposure by class"
        caption="Sessions in which a key, token or password was found. It was removed before the transcript was stored."
        contentClassName="space-y-3"
      >
        <p className="text-xs text-text-2">
          <span className="font-mono text-text">
            {redaction.sessionsWithSecrets ?? 'Hidden to protect individuals:'}
          </span>{' '}
          of <span className="font-mono text-text">{redaction.totalSessionsWithTranscript}</span>{' '}
          transcripts in this period had a secret removed.
        </p>
        <HeldRows
          empty={
            <CardEmpty>
              No secrets were redacted in this period. Sessions from before an upgrade may be
              missing: ask your operator to run the backfill-redaction job.
            </CardEmpty>
          }
          noun="class"
          rows={redaction.classes}
        >
          {(shown) => (
            <Table columns={[{ label: 'Class' }, { align: 'right', label: 'Sessions' }]}>
              {shown.map((c) => (
                <Row key={c.redactionClass}>
                  <Cell className="text-text">
                    {REDACTION_CLASS_LABELS[c.redactionClass] ?? c.redactionClass}
                  </Cell>
                  <Cell num className="text-text">
                    {c.sessionCount.toLocaleString()}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </Card>

      {/* Not a secret, and in nearly every session, so it is kept out of the numbers above. */}
      <Card title="Personal data" caption="Email addresses, removed before storage like secrets.">
        <p className="text-xs text-text-2">
          <span className="font-mono text-text">
            {redaction.sessionsWithPersonalData ?? 'Hidden to protect individuals:'}
          </span>{' '}
          of <span className="font-mono text-text">{redaction.totalSessionsWithTranscript}</span>{' '}
          transcripts in this period had an email address removed. Most come from commit authors, so
          a high number is normal. They do not count as secrets or trigger the secret alert.
        </p>
      </Card>

      {/* One row is one session, so only for a reader who may see individuals. */}
      {canView && (
        <Card
          title="Recent secret exposures"
          caption="The latest sessions in which a secret was found. Start a review here. Only the kind of secret is kept, never its value."
          contentClassName="space-y-3"
        >
          {recentExposures.length === 0 ? (
            <CardEmpty>No secrets were redacted in this period.</CardEmpty>
          ) : (
            <Table
              columns={[
                { label: 'When' },
                { label: 'Agent' },
                { label: 'Repo' },
                { label: 'Classes' },
              ]}
            >
              {recentExposures.map((r) => (
                <Row key={r.sessionId}>
                  <Cell className="text-xs text-text-2">{fmtDayShort(r.startedAt)}</Cell>
                  <Cell className="text-xs text-text">{agentDisplayName(r.agentType)}</Cell>
                  <Cell className="text-xs text-text-2">{r.repoName ?? '—'}</Cell>
                  <Cell className="text-xs text-text-2">
                    {r.redactionClasses.map((c) => REDACTION_CLASS_LABELS[c] ?? c).join(', ')}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </Card>
      )}

      {/* Large data movements */}
      {canView && (
        <Card
          title="Largest data movements"
          caption="Biggest single tool outputs on network / MCP / file-read — the rows to eyeball first. Sizes only; no content is stored."
          contentClassName="space-y-3"
        >
          {largeOutputs.length === 0 ? (
            <CardEmpty>No sized tool outputs in this period.</CardEmpty>
          ) : (
            <Table
              columns={[
                { label: 'When' },
                { label: 'Tool' },
                { label: 'Repo' },
                { align: 'right', label: 'Output' },
              ]}
            >
              {largeOutputs.map((r, i) => (
                <Row key={`${r.sessionId}-${i}`}>
                  <Cell className="text-xs text-text-2">{fmtDayShort(r.ts)}</Cell>
                  <Cell className="text-xs">
                    <span className="font-mono text-text">{r.toolName ?? '—'}</span>
                    {r.category && <span className="ml-1.5 text-text-3">{r.category}</span>}
                  </Cell>
                  <Cell className="text-xs text-text-2">{r.repoName ?? '—'}</Cell>
                  <Cell num className="text-text-2">
                    {fmtBytes(r.outputBytes)}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </Card>
      )}

      <p className="text-xs text-text-3 text-center pt-2">
        Aggregate and visibility-scoped: only developers who share metadata with the org contribute,
        and no tool inputs/outputs are stored — the events firehose keeps hashes and byte sizes
        only.
      </p>
    </div>
  );
}

function CategoryTable({ rows }: { rows: CategoryExposureRow[] }) {
  const maxCalls = Math.max(...rows.map((r) => r.totalCalls), 1);
  return (
    <Table
      columns={[
        { label: 'Category' },
        { label: 'Risk' },
        { label: 'Volume' },
        { align: 'right', label: 'Calls' },
        { align: 'right', label: 'Developers' },
        { align: 'right', label: 'Repos' },
      ]}
    >
      {rows.map((r) => {
        const meta = CATEGORY_META[r.category] ?? { label: r.category, risk: 'low' as const };
        return (
          <Row key={r.category}>
            <Cell className="text-text">{meta.label}</Cell>
            <Cell>
              <Badge tone={RISK_TONE[meta.risk] ?? 'neutral'}>{meta.risk}</Badge>
            </Cell>
            <Cell className="w-1/3">
              <div className="h-1.5 rounded-full bg-surface-2">
                <div
                  className={`h-full rounded-full ${meta.risk === 'high' ? 'bg-crit/60' : 'bg-accent-muted'}`}
                  style={{ width: `${(r.totalCalls / maxCalls) * 100}%` }}
                />
              </div>
            </Cell>
            <Cell num className="text-text-2">
              {r.totalCalls.toLocaleString()}
            </Cell>
            <Cell num className="text-text-2">
              {r.distinctUsers}
            </Cell>
            <Cell num className="text-text-2">
              {r.distinctRepos}
            </Cell>
          </Row>
        );
      })}
    </Table>
  );
}
