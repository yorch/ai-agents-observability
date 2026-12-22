import { skillSubjectId } from '@ai-agents-observability/schemas';
import type { ReactNode } from 'react';
import { Badge, Card, CardEmpty, Cell, Method, Row, Table } from '@/components/ui';
import { Sparkline } from '@/components/ui/chart/Sparkline';
import { fmtDate, fmtPctOrDash } from '@/lib/fmt';
import type { Held } from '@/lib/small-groups';
import { fmtPValue } from '@/lib/stats';
import type { DeprecationCandidate, SubjectQualityRow } from '@/lib/subject-quality-queries';
import {
  compareSubjectOutcomes,
  SUBJECT_MIN_CALLS,
  SUBJECT_MIN_SESSIONS_PER_ARM,
  SUBJECT_SIGNIFICANCE_ALPHA,
  SUBJECT_TREND_MIN_POINTS,
  type SubjectSeriesPoint,
  subjectErrorRate,
} from '@/lib/subject-quality-queries';
import { HeldRows } from './HiddenGroups';

/**
 * The shared quality panel for skills and MCP servers (P13-004).
 *
 * One component serves `/org/skills`, `/org/mcp` and both team equivalents, so
 * the caveats below cannot be present on one page and missing on another —
 * which is how a hedged comparison turns into a verdict.
 *
 * Three things are deliberate in the rendering:
 *
 * - Every rate carries its sample size, in the same cell.
 * - A comparison below the volume gate renders the words "not yet measurable"
 *   rather than a greyed-out number. A number the reader is asked to discount
 *   still anchors them.
 * - Nothing is sorted by quality and nothing is badged good/bad. The table is
 *   ordered by invocation volume, which is a fact, not a judgement.
 */

/**
 * The stored error-rate series for one subject (P13-013).
 *
 * Renders nothing but a word below `SUBJECT_TREND_MIN_POINTS`. Two points make
 * a line, not a trend, and a two-point sparkline reads as a direction the data
 * does not support — the same reason the outcome comparison says "not yet
 * measurable" rather than greying out a number.
 *
 * Each line scales to its own range deliberately: these are error rates for
 * unrelated subjects, so a shared domain would flatten every well-behaved
 * subject into a straight line at the bottom and say nothing about its shape.
 * The accompanying "Downstream errors" cell carries the magnitude.
 */
function trendCell(
  series: Map<string, SubjectSeriesPoint[]> | undefined,
  row: { kind: string; name: string },
): ReactNode {
  if (!series) {
    return null;
  }
  const id =
    row.kind === 'mcp_server' ? row.name : skillSubjectId(row.kind as 'skill' | 'slash', row.name);
  const points = series.get(id) ?? [];
  if (points.length < SUBJECT_TREND_MIN_POINTS) {
    return (
      <span className="text-xs text-text-3">
        {points.length === 0
          ? 'no history yet'
          : `${points.length} of ${SUBJECT_TREND_MIN_POINTS} days`}
      </span>
    );
  }
  const last = points[points.length - 1]?.value ?? 0;
  const first = points[0]?.value ?? 0;
  return (
    <span
      className="inline-flex items-center"
      role="img"
      aria-label={`Error rate over ${points.length} days, ${fmtPctOrDash(first, 1)} to ${fmtPctOrDash(last, 1)}`}
    >
      <Sparkline points={points.map((p) => p.value)} tone={last > first ? 'warn' : 'neutral'} />
    </span>
  );
}

/** A null arm is hidden to protect individuals. */
function frictionCell(arm: { medianFriction: number | null; sessionCount: number } | null): string {
  if (arm === null) {
    return 'hidden';
  }
  if (arm.sessionCount < SUBJECT_MIN_SESSIONS_PER_ARM || arm.medianFriction === null) {
    return '—';
  }
  return arm.medianFriction.toFixed(2);
}

const OUTCOME_LABEL: Record<'reverted' | 'ciFailed', string> = {
  ciFailed: 'CI failure',
  reverted: 'revert',
};

export function SubjectQualityPanel({
  caption,
  rows,
  series,
  subjectNoun,
  title,
}: {
  caption: string;
  rows: Held<SubjectQualityRow>;
  /**
   * The stored error-rate series per subject id (P13-013), keyed the same way
   * `scores.subject_id` is. Optional: a caller that has not loaded it renders
   * the panel exactly as before rather than an empty column.
   */
  series?: Map<string, SubjectSeriesPoint[]>;
  /** "skill" or "MCP server" — drives the copy, never a hardcoded agent name. */
  subjectNoun: string;
  title: string;
}) {
  // Acronyms ("MCP server") keep their case; the article follows the spoken
  // first letter ("an MCP server", "a skill").
  const isAcronym = /^[A-Z]{2,}/.test(subjectNoun);
  const noun = isAcronym ? subjectNoun : subjectNoun.toLowerCase();
  const article = /^(MCP|[AEIOUaeiou])/.test(subjectNoun) ? 'an' : 'a';

  return (
    <Card caption={caption} flush title={title}>
      <div className="px-4 pb-4">
        <HeldRows
          empty={<CardEmpty>No {subjectNoun} effectiveness data in this period.</CardEmpty>}
          noun={noun}
          rows={rows}
        >
          {(shown) => (
            <>
              <Table
                columns={[
                  { label: subjectNoun },
                  { align: 'right', label: 'Uses', mono: true },
                  { align: 'right', label: 'Developers', mono: true },
                  { align: 'right', label: 'Errors after', mono: true },
                  { label: 'Error trend' },
                  { label: 'Friction with / without', mono: true },
                  { label: 'Pull request outcomes' },
                ]}
              >
                {shown.map((r) => {
                  const comparisons = compareSubjectOutcomes(r);
                  const errorRate = subjectErrorRate(r);
                  return (
                    <Row key={`${r.kind}:${r.name}`}>
                      <Cell className="whitespace-nowrap">
                        <span className="font-mono text-text">
                          {r.kind === 'mcp_server' ? '' : '/'}
                          {r.name}
                        </span>
                        {r.kind !== 'mcp_server' && (
                          <span className="ml-2 text-xs capitalize text-text-3">{r.kind}</span>
                        )}
                      </Cell>
                      <Cell num className="text-text-2">
                        {r.invocations.toLocaleString()}
                      </Cell>
                      <Cell num className="text-text-2">
                        {r.distinctUsers}
                      </Cell>
                      <Cell num className="text-text-2">
                        {errorRate === null ? (
                          <span className="text-text-3">
                            {r.downstreamKnown === 0 && r.downstreamCalls > 0
                              ? 'not reported'
                              : `under ${SUBJECT_MIN_CALLS} calls`}
                          </span>
                        ) : (
                          <>
                            {fmtPctOrDash(errorRate, 1)}
                            <span className="ml-1 text-xs text-text-3">
                              / {r.downstreamKnown.toLocaleString()}
                            </span>
                          </>
                        )}
                      </Cell>
                      <Cell className="text-text-2">{trendCell(series, r)}</Cell>
                      <Cell className="whitespace-nowrap font-mono text-text-2">
                        {frictionCell(r.with)} / {frictionCell(r.without)}
                        <span className="block text-xs text-text-3">
                          {r.with.sessionCount.toLocaleString()} /{' '}
                          {r.without?.sessionCount.toLocaleString() ?? 'hidden'} sessions
                        </span>
                      </Cell>
                      <Cell>
                        <div className="flex min-w-max flex-col items-start gap-1.5">
                          {comparisons.map((c) =>
                            c.measurable && c.pValue !== null ? (
                              <Badge
                                key={c.outcome}
                                tone={c.pValue < SUBJECT_SIGNIFICANCE_ALPHA ? 'accent' : 'neutral'}
                              >
                                {OUTCOME_LABEL[c.outcome]} {fmtPctOrDash(c.rateWith, 1)} vs{' '}
                                {fmtPctOrDash(c.rateWithout, 1)} · {fmtPValue(c.pValue)}
                              </Badge>
                            ) : (
                              <Badge key={c.outcome} tone="neutral">
                                {OUTCOME_LABEL[c.outcome]}:{' '}
                                {r.without ? 'too few sessions' : 'hidden'}
                              </Badge>
                            ),
                          )}
                        </div>
                      </Cell>
                    </Row>
                  );
                })}
              </Table>

              <p className="mt-3 text-xs text-text-2">
                A difference is a reason to look closer, not proof that the {noun} caused it.
              </p>
              <Method className="mt-2">
                <p>
                  <span className="text-text">Friction with / without</span> is the median friction
                  score (0 smooth, 1 stuck) of sessions that used {article} {noun}, next to sessions
                  of the same shape that did not. <span className="text-text">Errors after</span> is
                  the share of tool calls that failed later in the same session.
                </p>
                <p>
                  Matching by shape compares debugging work with debugging work. It does not cover
                  how hard the task was, the repository, or who chose to use the {noun}: one that
                  people reach for on hard problems looks worse than one for easy problems.
                </p>
                <p>
                  A comparison needs at least {SUBJECT_MIN_SESSIONS_PER_ARM} sessions on each side,
                  and an error rate at least {SUBJECT_MIN_CALLS} calls. Pull request outcomes use a
                  two-tailed Fisher&rsquo;s exact test at &alpha;&nbsp;=&nbsp;
                  {SUBJECT_SIGNIFICANCE_ALPHA}. Uses count scored sessions only, so they can be
                  lower than in other tables on this page.
                </p>
              </Method>
            </>
          )}
        </HeldRows>
      </div>
    </Card>
  );
}

/**
 * Zero-invocation subjects, reported rather than omitted (`OPPORTUNITIES.md`
 * §3.3). The platform observes; it never disables anything or recommends that
 * anyone else does.
 */
export function DeprecationCandidates({
  candidates,
  windowDays,
}: {
  candidates: Held<DeprecationCandidate>;
  windowDays: number;
}) {
  return (
    <Card
      caption="Used before this period, but not in it. Nothing is turned off: whether to retire one is your decision."
      flush
      title="Deprecation candidates"
    >
      <div className="px-4 pb-4">
        <HeldRows
          empty={<CardEmpty>No deprecation candidates in this period.</CardEmpty>}
          noun="skill"
          rows={candidates}
        >
          {(shown) => (
            <Table
              columns={[
                { label: 'Name' },
                { label: 'Type' },
                { align: 'right', label: `Uses before the last ${windowDays} days`, mono: true },
                { align: 'right', label: 'Last used' },
              ]}
            >
              {shown.map((c) => (
                <Row key={`${c.kind}:${c.name}`}>
                  <Cell>
                    <span className="font-mono text-text">{c.name}</span>
                  </Cell>
                  <Cell className="text-xs capitalize text-text-3">{c.kind.replace('_', ' ')}</Cell>
                  <Cell num className="text-text-2">
                    {c.historicInvocations.toLocaleString()}
                  </Cell>
                  <Cell num className="text-text-2">
                    {fmtDate(c.lastUsedAt)}
                  </Cell>
                </Row>
              ))}
            </Table>
          )}
        </HeldRows>
      </div>
    </Card>
  );
}
