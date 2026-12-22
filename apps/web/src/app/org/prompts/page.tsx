import { PageHeader } from '@/components/team-org/PageHeader';
import { Badge, Card, CardEmpty, Cell, EmptyState, Method, Row, Table } from '@/components/ui';
import { frictionBadge } from '@/lib/effectiveness';
import { fmtUsd } from '@/lib/fmt';
import { MIN_CLUSTER_SESSIONS } from '@/lib/knowledge-queries';
import { getPromptIntents, type PromptIntentRow } from '@/lib/prompt-queries';
import { requireOrgViewer } from '@/lib/roles';
import { MIN_GROUP_USERS } from '@/lib/small-groups';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Prompts · Org' };

export const dynamic = 'force-dynamic';

// E3: Prompt pattern mining — clusters user prompts by intent and shows
// success/cost per cluster. Same trust model as /org/knowledge: aggregate,
// visibility-scoped, small-n suppressed, no conversation content shown.

export default async function OrgPromptsPage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 90) as 7 | 30 | 90;
  const since = daysAgo(range);
  const { intents: visible, suppressed, totalSessions } = await getPromptIntents(since);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="What people ask agents to do, grouped by intent"
        range={range}
        title="Prompts"
      />

      {totalSessions === 0 ? (
        <EmptyState title="No indexed transcripts in this window.">
          Prompt clustering runs over the transcript full-text index, populated by the
          <span className="font-mono"> index-transcripts</span> ingest job. It appears here once
          transcripts have been shipped and indexed.
        </EmptyState>
      ) : (
        <>
          <Card
            contentClassName="space-y-4"
            title="Intents by share of sessions"
            caption={`Share of the ${totalSessions.toLocaleString()} indexed sessions whose prompts matched each intent.`}
          >
            {visible.length === 0 ? (
              <CardEmpty>
                No intent has {MIN_CLUSTER_SESSIONS} sessions from {MIN_GROUP_USERS} developers in
                this period.
              </CardEmpty>
            ) : (
              <div className="space-y-2.5">
                {visible.map((i) => (
                  <IntentBar key={i.id} intent={i} total={totalSessions} />
                ))}
              </div>
            )}
          </Card>

          {visible.length > 0 && (
            <Card
              contentClassName="space-y-4"
              title="Cost & friction by intent"
              caption="Average cost and friction score per session for each intent cluster."
            >
              <Table
                columns={[
                  { label: 'Intent' },
                  { align: 'right', label: 'Sessions' },
                  { align: 'right', label: 'Prompts' },
                  { align: 'right', label: 'Developers' },
                  { align: 'right', label: 'Total cost' },
                  { align: 'right', label: 'Cost / session' },
                  { align: 'right', label: 'Avg friction' },
                ]}
              >
                {visible.map((i) => (
                  <IntentRow key={i.id} intent={i} />
                ))}
              </Table>
            </Card>
          )}

          <Method>
            <p>
              Prompts are matched to intents by a fixed list of keywords, so the result shows a
              direction, not an exact count. A session can match more than one (&ldquo;write a
              test&rdquo; matches both implement and test), so the costs overlap and do not add up
              to the total.
            </p>
            <p>
              Only developers who share activity with the org are counted. A row needs{' '}
              {MIN_CLUSTER_SESSIONS} sessions from {MIN_GROUP_USERS} developers
              {suppressed > 0 ? `; ${suppressed} with fewer are left out here` : ''}. No prompt text
              is shown.
            </p>
          </Method>
        </>
      )}
    </div>
  );
}

function IntentBar({ intent, total }: { intent: PromptIntentRow; total: number }) {
  const share = total > 0 ? intent.sessionCount / total : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-sm">
        <span className="text-text">{intent.label}</span>
        <span className="text-xs text-text-2">
          {intent.sessionCount.toLocaleString()} sessions · {intent.userCount} developers ·{' '}
          {(share * 100).toFixed(0)}%
        </span>
      </div>
      <div className="h-2 rounded-full bg-surface-2">
        <div
          className="h-full rounded-full bg-accent-muted"
          style={{ width: `${Math.max(2, share * 100)}%` }}
        />
      </div>
    </div>
  );
}

function IntentRow({ intent }: { intent: PromptIntentRow }) {
  const friction = intent.avgFriction !== null ? frictionBadge(intent.avgFriction) : null;
  return (
    <Row>
      <Cell className="text-text">{intent.label}</Cell>
      <Cell num className="text-text-2">
        {intent.sessionCount.toLocaleString()}
      </Cell>
      <Cell num className="text-text-2">
        {intent.promptCount.toLocaleString()}
      </Cell>
      <Cell num className="text-text-2">
        {intent.userCount}
      </Cell>
      <Cell num className="text-text-2">
        {fmtUsd(intent.totalCostUsd)}
      </Cell>
      <Cell num className="text-text-2">
        {fmtUsd(intent.avgCostUsd)}
      </Cell>
      <Cell num>
        {friction ? (
          <Badge tone={friction.tone}>{friction.label}</Badge>
        ) : (
          <span className="text-text-3">—</span>
        )}
      </Cell>
    </Row>
  );
}
