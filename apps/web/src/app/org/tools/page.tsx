import { agentDisplayName } from '@ai-agents-observability/schemas';
import { CostAttributionNote } from '@/components/CostAttributionNote';
import { ArrowRightIcon } from '@/components/icons';
import { HiddenNote, HiddenOrgView } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, Cell, ChartHover, Row, SeriesBadge, Stat, Table } from '@/components/ui';
import { cx } from '@/components/ui/cx';
import { getAttributionCoverage } from '@/lib/attribution-coverage';
import { ciPassRate } from '@/lib/ci-pass-rate';
import { fmtDayShort, fmtDurationOrDash, fmtPct, fmtUsd, fmtUsdOrDash } from '@/lib/fmt';
import {
  type CategoryStatRow,
  type DailyToolVolumeRow,
  getDailyToolVolume,
  getMcpServerUsage,
  getOrgSkillSequences,
  getOrgUniqueToolCount,
  getSkillAdoptionFunnel,
  getSkillRoi,
  getSkillUsage,
  getTeamSkillMatrix,
  getToolCategoryBreakdown,
  getToolStats,
  type McpServerRow,
  type OrgSkillSequenceRow,
  orgViewIsHidden,
  orgVisibleUserIds,
  type SkillAdoptionRow,
  type SkillRoiRow,
  type SkillRow,
  type TeamSkillRow,
  type ToolStatRow,
} from '@/lib/org-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { daysAgo } from '@/lib/time';
import { toolCategoryLabel } from '@/lib/tool-category-labels';
export const dynamic = 'force-dynamic';

export default async function OrgToolsPage({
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
    return <HiddenOrgView range={range} title="Tools" />;
  }

  const visibleIds = await orgVisibleUserIds(since);
  const [
    tools,
    categories,
    mcpServers,
    skills,
    dailyVolume,
    teamSkillMatrix,
    skillAdoption,
    skillSequences,
    skillRoi,
    coverage,
    uniqueTools,
  ] = await Promise.all([
    getToolStats(since, canView, 20),
    getToolCategoryBreakdown(since, canView),
    getMcpServerUsage(since, canView),
    getSkillUsage(since, canView),
    getDailyToolVolume(since, canView),
    getTeamSkillMatrix(since, canView),
    getSkillAdoptionFunnel(since, canView),
    getOrgSkillSequences(since, canView),
    getSkillRoi(since, canView),
    getAttributionCoverage(visibleIds, since),
    getOrgUniqueToolCount(since),
  ]);

  // Totals come from the full-window category breakdown, not the capped Top-20
  // table (which would understate them); unique tools is its own uncapped count.
  const totalCalls = categories.reduce((s, c) => s + c.callCount, 0);
  const totalDenials = categories.reduce((s, c) => s + c.denyCount, 0);
  const overallDenyRate = totalCalls > 0 ? totalDenials / totalCalls : 0;
  // Per call, over every tool. A mean of per-tool means lets one rare slow tool
  // set the headline.
  const timedCalls = categories.reduce((s, c) => s + c.timedCallCount, 0);
  const totalDurationMs = categories.reduce((s, c) => s + c.totalDurationMs, 0);
  const overallAvgDuration = timedCalls > 0 ? Math.round(totalDurationMs / timedCalls) : null;

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description={`Tools & skills · trailing ${range} days · across the org`}
        range={range}
        title="Tools"
      />

      {/* Summary cards */}
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Stat label="Tool calls" value={totalCalls.toLocaleString()} sub={`last ${range}d`} />
        <Stat label="Unique tools" value={uniqueTools.toLocaleString()} />
        <Stat
          label="Denial rate"
          value={totalCalls > 0 ? `${(overallDenyRate * 100).toFixed(1)}%` : '—'}
          accent={overallDenyRate > 0.05 ? 'warn' : undefined}
        />
        <Stat label="Avg duration" value={fmtDurationOrDash(overallAvgDuration)} sub="per call" />
      </div>

      {/* Daily volume trend */}
      {dailyVolume.length > 0 && (
        <Card title={`Daily tool call volume (${range}d)`}>
          <DailyVolumeBars volume={dailyVolume} />
          <HiddenNote noun="day" rows={dailyVolume} />
        </Card>
      )}

      {/* Top tools table */}
      <Card title={`Top 20 tools (${range}d)`} contentClassName="space-y-3">
        <HiddenNote noun="tool" rows={tools} />
        {tools.length === 0 ? (
          tools.hidden ? null : (
            <CardEmpty>No tool activity in this period.</CardEmpty>
          )
        ) : (
          <>
            <ToolsTable tools={tools} />
            <CostAttributionNote coverage={coverage} />
          </>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-6 md:grid-cols-2">
        {/* Category breakdown */}
        <Card
          title="By category"
          caption="Top-level calls only; sub-agent spawns excluded; uncategorised calls counted as Other"
          contentClassName="space-y-3"
        >
          <HiddenNote noun="category" rows={categories} />
          {categories.length === 0 ? (
            categories.hidden ? null : (
              <CardEmpty>No tool activity in this period.</CardEmpty>
            )
          ) : (
            <CategoryBreakdown categories={categories} />
          )}
        </Card>

        {/* MCP servers */}
        <Card title="MCP servers" contentClassName="space-y-3">
          <HiddenNote noun="server" rows={mcpServers} />
          {mcpServers.length === 0 ? (
            mcpServers.hidden ? null : (
              <CardEmpty>No MCP usage in this period.</CardEmpty>
            )
          ) : (
            <McpTable servers={mcpServers} />
          )}
        </Card>
      </div>

      {/* Skills & slash commands — always rendered so the section is visible even before data */}
      <Card title="Skills & slash commands" contentClassName="space-y-3">
        <HiddenNote noun="skill" rows={skills} />
        {skills.length === 0 ? (
          skills.hidden ? null : (
            <CardEmpty>
              No skill or slash command invocations in this period. Skills are captured when the{' '}
              <span className="font-mono text-text-2">Skill</span> tool fires (e.g.{' '}
              <span className="font-mono text-text-2">/code-review</span>,{' '}
              <span className="font-mono text-text-2">/commit</span>).
            </CardEmpty>
          )
        ) : (
          <>
            <SkillsTable skills={skills} adoption={skillAdoption} />
            <CostAttributionNote coverage={coverage} />
          </>
        )}
      </Card>

      {/* Team skill matrix */}
      {teamSkillMatrix.length > 0 && (
        <Card
          title="Skill adoption by team"
          caption="Which skills each team uses most"
          contentClassName="space-y-3"
        >
          <TeamSkillMatrix rows={teamSkillMatrix} />
        </Card>
      )}

      {/* Skill workflows */}
      {skillSequences.length > 0 && (
        <Card
          title="Skill workflows"
          caption="Most common consecutive skill pairs within sessions"
          contentClassName="space-y-3"
        >
          <SkillSequences rows={skillSequences} />
        </Card>
      )}

      {/* Skill ROI */}
      {skillRoi.length > 0 && (
        <Card
          title="Skill × PR CI status"
          caption="Sessions using each skill, broken down by PR CI outcome"
          contentClassName="space-y-3"
        >
          <SkillRoiTable rows={skillRoi} />
        </Card>
      )}
    </div>
  );
}

function DailyVolumeBars({ volume }: { volume: DailyToolVolumeRow[] }) {
  const max = Math.max(...volume.map((v) => v.callCount), 1);
  const anyDenied = volume.some((v) => v.denyCount > 0);
  // Thin the date labels the way BarChart does so neighbours never collide.
  const labelEvery = Math.ceil(volume.length / 10);
  return (
    <>
      {/*
        `denyCount` used to exist only in `title` AND as a warn-coloured region —
        unreachable by keyboard, and colour as the sole visual encoding. It is now
        rendered as text whenever it is non-zero, so the fact of a denial does not
        depend on distinguishing two hues.

        The `Legend` primitive is deliberately NOT used here. It paints its
        swatches from the SERIES palette (`seriesBg(index)`), and these bars are
        `accent-muted` with a `warn` sub-bar — `warn` being correct, since a
        denial is a state rather than a chart series, which is exactly what the
        status tokens are reserved for. Passing this through `Legend` would show
        two series colours that appear nowhere in the chart, which is worse than
        no legend. This one maps the real tokens instead.
      */}
      <ChartHover>
        <div className="overflow-x-auto pt-6">
          <div className="flex h-28 min-w-[480px] items-end gap-0.5">
            {volume.map((v, i) => {
              const height = Math.max(4, (v.callCount / max) * 112);
              const denyHeight = v.callCount > 0 ? (v.denyCount / v.callCount) * height : 0;
              const label = fmtDayShort(new Date(v.day));
              return (
                <div
                  key={v.day.toISOString()}
                  className="flex min-w-0 flex-1 flex-col items-center gap-1"
                >
                  <span className="text-[10px] text-text-3">{v.callCount}</span>
                  <div
                    role="img"
                    // biome-ignore lint/a11y/noNoninteractiveTabindex: chart marks need keyboard tooltip parity
                    tabIndex={0}
                    aria-label={`${label}: ${v.callCount} calls, ${v.denyCount} denied`}
                    data-tip={`${label}|${v.callCount} calls · ${v.denyCount} denied`}
                    className="w-full rounded-t bg-accent-muted relative min-h-1 outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent"
                    style={{ height: `${height}px` }}
                  >
                    {denyHeight > 0 && (
                      <div
                        className="absolute right-0 bottom-0 left-0 rounded-t bg-warn"
                        style={{ height: `${denyHeight}px` }}
                      />
                    )}
                  </div>
                  {/* Text, not colour, is what says a denial happened. */}
                  <span className="h-3 text-[10px] leading-3 text-warn">
                    {v.denyCount > 0 ? v.denyCount : ''}
                  </span>
                  <span className="h-3 w-full whitespace-nowrap text-center text-[10px] text-text-3">
                    {i % labelEvery === 0 ? label : ''}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      </ChartHover>
      {anyDenied && (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-text-2">
          <span className="h-2 w-2 shrink-0 rounded-sm bg-warn" />
          Number under a bar: denied calls (also in the chart data table)
        </p>
      )}
      <details className="mt-4 text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View chart data</summary>
        <Table
          columns={[
            { label: 'Day' },
            { align: 'right', label: 'Calls' },
            { align: 'right', label: 'Denied' },
          ]}
        >
          {volume.map((v) => (
            <Row key={v.day.toISOString()}>
              <Cell>{fmtDayShort(new Date(v.day))}</Cell>
              <Cell num>{v.callCount.toLocaleString()}</Cell>
              <Cell num>{v.denyCount.toLocaleString()}</Cell>
            </Row>
          ))}
        </Table>
      </details>
    </>
  );
}

function ToolsTable({ tools }: { tools: ToolStatRow[] }) {
  const maxCalls = Math.max(...tools.map((t) => t.callCount), 1);
  const multiAgent = new Set(tools.map((t) => t.agentType)).size > 1;
  return (
    <Table
      columns={[
        { label: 'Tool' },
        { label: 'Category' },
        { align: 'right', label: 'Calls' },
        { align: 'right', label: 'Denied' },
        { align: 'right', label: 'Deny %' },
        { align: 'right', label: 'Avg duration' },
        { align: 'right', label: 'Users' },
        // P14-004: two lenses on the same dollars, labelled apart so neither
        // reads as this tool's total spend — which their sum is not.
        { align: 'right', label: 'Turn share' },
        { align: 'right', label: 'Downstream' },
      ]}
    >
      {tools.map((t) => (
        <Row key={`${t.agentType ?? ''}:${t.toolName}:${t.category}`}>
          <Cell>
            <div className="space-y-1">
              {multiAgent && t.agentType && (
                <span className="block text-[10px] text-text-3">
                  {agentDisplayName(t.agentType)}
                </span>
              )}
              <span className="block min-w-40 max-w-72 font-mono text-xs text-text [overflow-wrap:anywhere]">
                {t.toolName}
              </span>
              <div className="h-1 w-full rounded-full bg-surface">
                <div
                  className="h-full rounded-full bg-accent-muted"
                  style={{ width: `${(t.callCount / maxCalls) * 100}%` }}
                />
              </div>
            </div>
          </Cell>
          <Cell className="whitespace-nowrap">
            <CategoryBadge category={t.category} />
          </Cell>
          <Cell num className="text-xs">
            {t.callCount.toLocaleString()}
          </Cell>
          <Cell num className="text-xs text-text-2">
            {t.denyCount > 0 ? t.denyCount.toLocaleString() : '—'}
          </Cell>
          <Cell num className="text-xs">
            {t.denyCount > 0 ? (
              <span className={t.denyRate > 0.1 ? 'text-warn' : 'text-text-2'}>
                {(t.denyRate * 100).toFixed(1)}%
              </span>
            ) : (
              <span className="text-text-3">—</span>
            )}
          </Cell>
          <Cell num className="text-xs text-text-2">
            {fmtDurationOrDash(t.avgDurationMs)}
          </Cell>
          <Cell num className="text-text-2 text-xs">
            {t.distinctUsers}
          </Cell>
          <Cell num className="text-text-2 text-xs">
            {fmtUsdOrDash(t.attributedCostUsd)}
          </Cell>
          <Cell num className="text-text-2 text-xs">
            {fmtUsdOrDash(t.downstreamCostUsd)}
          </Cell>
        </Row>
      ))}
    </Table>
  );
}

function CategoryBreakdown({ categories }: { categories: CategoryStatRow[] }) {
  const totalCalls = categories.reduce((s, c) => s + c.callCount, 0);
  return (
    <div className="space-y-2">
      {categories.map((c) => {
        const pct = totalCalls > 0 ? (c.callCount / totalCalls) * 100 : 0;
        return (
          <div key={c.category} className="space-y-1">
            <div className="flex justify-between text-xs">
              <span className="text-text">{toolCategoryLabel(c.category)}</span>
              <span className="text-text-2">
                {c.callCount.toLocaleString()}
                {c.denyCount > 0 && <span className="text-warn ml-1">({c.denyCount} denied)</span>}
              </span>
            </div>
            <div className="h-1.5 rounded-full bg-surface-2">
              <div
                className="h-full rounded-full bg-accent"
                style={{ width: `${pct.toFixed(1)}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

function McpTable({ servers }: { servers: McpServerRow[] }) {
  const grouped = new Map<
    string,
    { tools: McpServerRow[]; totalCalls: number; users: Set<number> }
  >();
  for (const row of servers) {
    if (!grouped.has(row.mcpServer)) {
      grouped.set(row.mcpServer, { tools: [], totalCalls: 0, users: new Set() });
    }
    const entry = grouped.get(row.mcpServer);
    if (!entry) {
      continue;
    }
    entry.tools.push(row);
    entry.totalCalls += row.callCount;
  }

  return (
    <div className="space-y-4">
      {[...grouped.entries()].map(([server, data]) => (
        <div key={server} className="space-y-2">
          <div className="flex justify-between items-baseline">
            <span className="font-mono text-xs font-semibold text-text">{server}</span>
            <span className="text-xs text-text-3">{data.totalCalls.toLocaleString()} calls</span>
          </div>
          <div className="pl-3 space-y-1 border-l border-border">
            {data.tools.map((t) => (
              <div
                key={`${t.mcpServer}/${t.mcpTool ?? '__server__'}`}
                className="flex justify-between text-xs"
              >
                <span className="font-mono text-text-2">{t.mcpTool ?? '(server-level)'}</span>
                <span className="text-text-3">
                  {t.callCount.toLocaleString()} · {t.distinctUsers} user
                  {t.distinctUsers !== 1 ? 's' : ''}
                </span>
              </div>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}

function SkillsTable({ adoption, skills }: { adoption: SkillAdoptionRow[]; skills: SkillRow[] }) {
  const maxCalls = Math.max(...skills.map((s) => s.callCount), 1);
  const adoptionByName = new Map(adoption.map((a) => [a.name, a]));

  return (
    <Table
      columns={[
        { label: 'Name' },
        { label: 'Type' },
        { align: 'right', label: 'Invocations' },
        { align: 'right', label: 'Users' },
        // The pre-P14-004 proxy, kept next to the real numbers rather than
        // replaced: it is the mean cost of whole sessions that used this skill,
        // credited entirely to it. Retiring it is someone's decision to take.
        { align: 'right', label: 'Avg session $' },
        { align: 'right', label: 'Turn share' },
        { align: 'right', label: 'Downstream' },
        { align: 'right', label: 'New / Return' },
      ]}
    >
      {skills.map((s) => {
        const adp = adoptionByName.get(s.name);
        return (
          <Row key={`${s.kind}:${s.name}`}>
            <Cell>
              <div className="space-y-1">
                <span className="font-mono text-xs text-text">{s.name}</span>
                <div className="h-1 w-full rounded-full bg-surface">
                  <div
                    className="h-full rounded-full bg-accent-muted"
                    style={{ width: `${(s.callCount / maxCalls) * 100}%` }}
                  />
                </div>
              </div>
            </Cell>
            <Cell>
              <span
                className={cx(
                  'rounded px-1.5 py-0.5 font-mono text-xs',
                  s.kind === 'skill' ? 'bg-accent-soft text-accent' : 'bg-surface-2 text-text-2',
                )}
              >
                {s.kind === 'skill' ? 'skill' : '/cmd'}
              </span>
            </Cell>
            <Cell num className="text-xs">
              {s.callCount.toLocaleString()}
            </Cell>
            <Cell num className="text-xs text-text-2">
              {s.distinctUsers}
            </Cell>
            <Cell num className="text-xs text-text-2">
              {s.avgSessionCostUsd != null ? fmtUsd(s.avgSessionCostUsd) : '—'}
            </Cell>
            <Cell num className="text-xs text-text-2">
              {fmtUsdOrDash(s.attributedCostUsd)}
            </Cell>
            <Cell num className="text-xs text-text-2">
              {fmtUsdOrDash(s.downstreamCostUsd)}
            </Cell>
            <Cell num className="text-xs text-text-2">
              {adp != null ? (
                <span>
                  <span className="text-good">{adp.newUsers}</span>
                  {' / '}
                  <span>{adp.returningUsers}</span>
                </span>
              ) : (
                '—'
              )}
            </Cell>
          </Row>
        );
      })}
    </Table>
  );
}

function TeamSkillMatrix({ rows }: { rows: TeamSkillRow[] }) {
  // Group skills by name, collect teams
  const bySkill = new Map<string, { kind: string; teams: Map<string, number> }>();
  for (const r of rows) {
    if (!bySkill.has(r.name)) {
      bySkill.set(r.name, { kind: r.kind, teams: new Map() });
    }
    bySkill.get(r.name)?.teams.set(r.teamName, r.callCount);
  }

  const allTeams = Array.from(new Set(rows.map((r) => r.teamName))).sort();

  if (allTeams.length === 0) {
    return <CardEmpty>No team membership recorded yet.</CardEmpty>;
  }

  return (
    // One column per team, so the column set is built rather than literal.
    <Table
      columns={[
        { label: 'Skill' },
        ...allTeams.map((t) => ({ align: 'right' as const, label: t })),
      ]}
    >
      {[...bySkill.entries()].map(([name, { kind, teams }]) => (
        <Row key={name}>
          <Cell>
            <span className="font-mono text-text">{name}</span>
            <span
              className={cx(
                'ml-2 rounded px-1 py-0.5 text-[10px]',
                kind === 'skill' ? 'bg-accent-soft text-accent' : 'bg-surface-2 text-text-2',
              )}
            >
              {kind === 'skill' ? 's' : '/'}
            </span>
          </Cell>
          {allTeams.map((t) => {
            const count = teams.get(t);
            return (
              <Cell num key={t}>
                {count != null ? (
                  <span className="text-text-2">{count.toLocaleString()}</span>
                ) : (
                  <span className="text-text-3">—</span>
                )}
              </Cell>
            );
          })}
        </Row>
      ))}
    </Table>
  );
}

function SkillSequences({ rows }: { rows: OrgSkillSequenceRow[] }) {
  const maxCount = Math.max(...rows.map((r) => r.transitionCount), 1);
  return (
    <div className="space-y-2">
      {rows.map((r) => (
        <div key={`${r.fromSkill}→${r.toSkill}`} className="space-y-1">
          <div className="flex items-center justify-between text-xs">
            <span className="flex items-center gap-1.5 font-mono">
              <span className="text-text-2">{r.fromSkill}</span>
              <ArrowRightIcon size={11} className="text-text-3" />
              <span className="text-accent">{r.toSkill}</span>
            </span>
            <span className="text-text-3">{r.transitionCount}×</span>
          </div>
          <div className="h-1 rounded-full bg-surface">
            <div
              className="h-full rounded-full bg-accent-muted"
              style={{ width: `${(r.transitionCount / maxCount) * 100}%` }}
            />
          </div>
        </div>
      ))}
    </div>
  );
}

function passRateTone(rate: number | null): string {
  if (rate === null) {
    return 'text-text-3';
  }
  return rate >= 0.8 ? 'text-good' : rate >= 0.5 ? 'text-warn' : 'text-crit';
}

const CI_COLORS: Record<string, string> = {
  failure: 'text-crit',
  pending: 'text-warn',
  success: 'text-good',
};

function SkillRoiTable({ rows }: { rows: SkillRoiRow[] }) {
  // Group by skill name, then list CI statuses
  const bySkill = new Map<string, SkillRoiRow[]>();
  for (const r of rows) {
    if (!bySkill.has(r.skillName)) {
      bySkill.set(r.skillName, []);
    }
    bySkill.get(r.skillName)?.push(r);
  }

  return (
    <div className="space-y-4">
      {/*
        `sessionCount` was title-only. The status WORD is already rendered under
        each segment, so the colour-only half of this chart was fixed earlier;
        this adds the count. One table for every skill rather than one per
        skill — a dozen collapsed tables is not a readable alternative.
      */}
      <ChartHover>
        <div className="space-y-4">
          {[...bySkill.entries()].map(([skill, ciRows]) => {
            const total = ciRows.reduce((s, r) => s + r.sessionCount, 0);
            const passRate = ciPassRate(ciRows);
            return (
              <div key={skill} className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <span className="font-mono text-text">{skill}</span>
                  <span className={cx('font-mono', passRateTone(passRate))}>
                    {passRate === null ? 'n/a' : `${fmtPct(passRate)} pass`}
                  </span>
                </div>
                <div className="flex gap-1">
                  {ciRows.map((r) => {
                    const w = total > 0 ? (r.sessionCount / total) * 100 : 0;
                    const cls = CI_COLORS[r.ciStatus] ?? 'text-text-3';
                    return (
                      <div
                        key={r.ciStatus}
                        className="text-[10px] font-mono"
                        style={{ width: `${w}%` }}
                      >
                        <div
                          role="img"
                          // biome-ignore lint/a11y/noNoninteractiveTabindex: chart marks need keyboard tooltip parity
                          tabIndex={0}
                          aria-label={`${skill}, ${r.ciStatus}: ${r.sessionCount} sessions`}
                          data-tip={`${r.ciStatus}|${r.sessionCount} sessions`}
                          className={cx(
                            'h-2 rounded-sm outline-offset-2 focus-visible:outline-2 focus-visible:outline-accent',
                            r.ciStatus === 'success'
                              ? 'bg-good/50'
                              : r.ciStatus === 'failure'
                                ? 'bg-crit/50'
                                : 'bg-warn/50',
                          )}
                        />
                        {/* Distinct short words, not a 4-char slice — "pass"/"fail"/"pending". */}
                        <span className={cx(cls, 'block truncate text-center')}>
                          {r.ciStatus === 'success'
                            ? 'pass'
                            : r.ciStatus === 'failure'
                              ? 'fail'
                              : r.ciStatus}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            );
          })}
        </div>
      </ChartHover>
      <p className="text-xs text-text-3">pass = success ÷ (success + failure); pending excluded</p>
      <details className="text-sm text-text-2">
        <summary className="cursor-pointer text-text-3">View CI outcomes</summary>
        <Table
          columns={[
            { label: 'Skill' },
            { label: 'CI status' },
            { align: 'right', label: 'Sessions' },
          ]}
        >
          {[...bySkill.entries()].flatMap(([skill, ciRows]) =>
            ciRows.map((r) => (
              <Row key={`${skill}-${r.ciStatus}`}>
                <Cell>{skill}</Cell>
                <Cell>{r.ciStatus}</Cell>
                <Cell num>{r.sessionCount.toLocaleString()}</Cell>
              </Row>
            )),
          )}
        </Table>
      </details>
    </div>
  );
}

// Categories, not severities — each gets its own fixed series slot so no two
// kinds share a colour and none of them reads as a warning. Keys are the
// `TOOL_CATEGORIES` taxonomy; `task`/`other` stay neutral.
const CATEGORY_SERIES: Record<string, number> = {
  exec: 1,
  fs_read: 0,
  fs_write: 5,
  mcp: 4,
  search: 3,
  web: 2,
};

function CategoryBadge({ category }: { category: string }) {
  return (
    <SeriesBadge index={CATEGORY_SERIES[category] ?? null}>
      {toolCategoryLabel(category)}
    </SeriesBadge>
  );
}
