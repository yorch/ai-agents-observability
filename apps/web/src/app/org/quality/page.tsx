import { JiraLink } from '@/components/JiraLink';
import { HeldRows, HiddenNote } from '@/components/team-org/HiddenGroups';
import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, Cell, Method, Row, Table } from '@/components/ui';
import { getJiraBase } from '@/lib/config';
import { fmtDate, fmtPct, fmtUsd } from '@/lib/fmt';
import { getDefectAttributions, getOutcomesByFrictionBand } from '@/lib/quality-queries';
import { canViewIndividuals, requireOrgViewer } from '@/lib/roles';
import { heldTotal, PR_COST_NOTE, shownRows } from '@/lib/small-groups';
import type { BandOutcomeKey } from '@/lib/stats';
import { compareBandsToBaseline, fmtPValue } from '@/lib/stats';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Quality · Org' };

export const dynamic = 'force-dynamic';

// Below this many merged PRs a band's rates say very little — show them muted
// with the sample size, never as a confident number.
const MIN_SAMPLE = 10;

// Two-tailed Fisher's exact p-value below which a band's rate is marked as
// significantly different from the low-friction baseline.
const SIGNIFICANCE_ALPHA = 0.05;

const BAND_LABELS: Record<string, string> = {
  high: 'High friction',
  low: 'Low friction',
  medium: 'Medium friction',
};

export default async function OrgQualityPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  const { orgRole } = await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 90) as 7 | 30 | 90;
  const since = daysAgo(range);
  const canView = canViewIndividuals(orgRole);

  const [bands, defects] = await Promise.all([
    getOutcomesByFrictionBand(since, canView),
    getDefectAttributions(since, canView),
  ]);
  const jiraBase = getJiraBase();

  const { value: totalPrs } = heldTotal(bands, (b) => b.mergedPrs);

  // Fisher's exact p-values for each medium/high rate vs the low baseline —
  // exact at any n, so small bands honestly come back "not significant".
  const pValues = new Map(
    compareBandsToBaseline(shownRows(bands)).map((c) => [`${c.band}:${c.outcome}`, c.pValue]),
  );

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="How the way people work with agents relates to what happens to their pull requests"
        population="all pull requests in the connected repos"
        range={range}
        title="Quality"
      />

      {/* Outcome rates by friction band */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">
          PR outcomes by session friction
        </h2>
        <HiddenNote noun="band" rows={bands} />
        {!totalPrs ? (
          bands.hidden ? null : (
            <CardEmpty>
              No merged PRs with friction-scored contributing sessions in this period. Friction
              scores are computed nightly by the compute-effectiveness job.
            </CardEmpty>
          )
        ) : (
          <Table
            columns={[
              { label: 'Contributing-session friction' },
              { align: 'right', label: 'Merged PRs' },
              { align: 'right', label: 'Revert rate' },
              { align: 'right', label: 'CI-failure rate' },
              { align: 'right', label: 'Bug-linked rate' },
              { align: 'right', label: 'Avg cost / PR' },
            ]}
          >
            {shownRows(bands).map((b) => {
              const smallSample = b.mergedPrs < MIN_SAMPLE;
              const rateCls = smallSample ? 'text-text-3' : 'text-text';
              const rateCell = (outcome: BandOutcomeKey, count: number) => {
                const p = pValues.get(`${b.band}:${outcome}`);
                const significant = p !== undefined && p < SIGNIFICANCE_ALPHA;
                return (
                  <Cell num className={`align-top ${rateCls}`}>
                    {fmtPct(count / b.mergedPrs)}
                    {significant && <span className="text-warn">*</span>}
                    {p !== undefined && (
                      <span
                        className={`block text-[10px] ${significant ? 'text-warn' : 'text-text-3'}`}
                      >
                        {fmtPValue(p)}
                      </span>
                    )}
                  </Cell>
                );
              };
              return (
                <Row key={b.band}>
                  <Cell className="align-top text-text">
                    {BAND_LABELS[b.band]}
                    {smallSample && <span className="ml-2 text-xs text-text-3">small sample</span>}
                  </Cell>
                  <Cell num className="align-top text-text-2">
                    {b.mergedPrs}
                  </Cell>
                  {rateCell('reverted', b.reverted)}
                  {rateCell('ciFailed', b.ciFailed)}
                  {rateCell('bugLinked', b.bugLinked)}
                  <Cell num className={`align-top ${rateCls}`}>
                    {b.avgCostUsd > 0 ? fmtUsd(b.avgCostUsd) : '—'}
                  </Cell>
                </Row>
              );
            })}
          </Table>
        )}
        <p className="text-xs text-text-2">
          Do pull requests go wrong more often when the sessions behind them got stuck? A difference
          is a reason to look closer, not proof of a cause. {PR_COST_NOTE}
        </p>
        <Method>
          <p>
            Merged PRs are grouped by the average friction score of their sessions, with the same
            limits as the friction bands. Groups under {MIN_SAMPLE} PRs are greyed out.
          </p>
          <p>
            The p-value compares a rate with the low-friction group (two-tailed Fisher&rsquo;s exact
            test); <span className="text-warn">*</span> marks p &lt; {SIGNIFICANCE_ALPHA}. Average
            cost is not tested. Bug links need the Jira sync; reverts and CI do not.
          </p>
        </Method>
      </Card>

      {/* Defect attribution */}
      <Card contentClassName="space-y-3">
        <h2 className="font-display text-sm font-semibold text-text">
          Bugs linked to tracked work
        </h2>
        <HeldRows
          empty={
            <p className="text-sm text-text-3">
              No Bug-type issues linked to tracked tickets. Attribution needs the Jira sync
              (JIRA_BASE_URL + JIRA_API_TOKEN) and Jira issue links between bugs and the work that
              introduced them.
            </p>
          }
          noun="ticket"
          rows={defects}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Bug' },
                { label: 'Link' },
                { label: 'Origin ticket' },
                { align: 'right', label: 'Origin merged PRs' },
                { align: 'right', label: 'Origin cost' },
                { align: 'right', label: 'Bug created' },
              ]}
            >
              {shown.map((d) => (
                <Row key={`${d.bugKey}-${d.originKey}-${d.linkPhrase ?? ''}`}>
                  <Cell>
                    <span className="font-mono text-xs">
                      <JiraLink jiraBase={jiraBase} jiraKey={d.bugKey} />
                    </span>
                    {d.bugSummary && (
                      <span className="ml-2 text-xs text-text-2">
                        {d.bugSummary.length > 50 ? `${d.bugSummary.slice(0, 50)}…` : d.bugSummary}
                      </span>
                    )}
                    {d.bugStatus && <span className="ml-2 text-xs text-text-3">{d.bugStatus}</span>}
                  </Cell>
                  <Cell className="text-xs text-text-2">{d.linkPhrase ?? 'linked'}</Cell>
                  <Cell className="text-xs">
                    <JiraLink jiraBase={jiraBase} jiraKey={d.originKey} />
                  </Cell>
                  <Cell num className="text-text-2">
                    {d.originMergedPrs}
                  </Cell>
                  <Cell num>{fmtUsd(d.originSpendUsd)}</Cell>
                  <Cell num className="text-xs text-text-2">
                    {fmtDate(d.bugCreatedAt)}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
        <p className="text-xs text-text-3">
          A bug appears here when a Jira issue link connects it (either direction) to a ticket whose
          PRs we track. The link phrase is shown verbatim — "is caused by" carries more weight than
          "relates to". This reports linkage; causation is a human judgement.
        </p>
      </Card>
    </div>
  );
}
