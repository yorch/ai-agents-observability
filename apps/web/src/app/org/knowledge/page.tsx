import { PageHeader } from '@/components/team-org/PageHeader';
import { Card, CardEmpty, EmptyState, Method } from '@/components/ui';
import {
  getKnowledgeTopics,
  type KnowledgeTopicRow,
  MIN_CLUSTER_SESSIONS,
} from '@/lib/knowledge-queries';
import { requireOrgViewer } from '@/lib/roles';
import { MIN_GROUP_USERS } from '@/lib/small-groups';
import { daysAgo } from '@/lib/time';

export const metadata = { title: 'Knowledge · Org' };

export const dynamic = 'force-dynamic';

// Knowledge-gap detection (Tier 2). Aggregate topic clustering over the transcript
// FTS index: which subjects developers asked the agent about most. A topic many
// sessions across many people keep hitting is a documentation / onboarding /
// tooling signal — the module 40 devs asked to explain has a docs problem.
//
// Privacy: aggregate and visibility-scoped in the query; the query also
// leaves out any topic that too few distinct people touched, so the view can never be
// used to infer that a specific person asked about something.

export default async function OrgKnowledgePage({
  searchParams,
}: {
  searchParams: Promise<{ range?: string }>;
}) {
  await requireOrgViewer();

  const { range: rangeParam } = await searchParams;
  const range = ([7, 30, 90].includes(Number(rangeParam)) ? Number(rangeParam) : 90) as 7 | 30 | 90;
  const since = daysAgo(range);
  const { suppressed, topics: visible, totalSessions } = await getKnowledgeTopics(since);

  return (
    <div className="space-y-6">
      <PageHeader
        breadcrumb="Org"
        description="What people ask agents about, by topic. Counts only, no content"
        range={range}
        title="Knowledge"
      />

      {totalSessions === 0 ? (
        <EmptyState title="No indexed transcripts in this window.">
          Topic clustering runs over the transcript full-text index, populated by the
          <span className="font-mono"> index-transcripts</span> ingest job. It appears here once
          transcripts have been shipped and indexed.
        </EmptyState>
      ) : (
        <>
          <Card contentClassName="space-y-4">
            <div>
              <h2 className="font-display text-sm font-semibold text-text">
                Topics by share of sessions
              </h2>
              <p className="mt-0.5 text-xs text-text-3">
                Share of the {totalSessions.toLocaleString()} indexed sessions whose prompts touched
                each topic. A high-reach topic is where docs, onboarding, or tooling could cut
                repeated questions.
              </p>
            </div>
            {visible.length === 0 ? (
              <CardEmpty>
                No topic has {MIN_CLUSTER_SESSIONS} sessions from {MIN_GROUP_USERS} developers in
                this period.
              </CardEmpty>
            ) : (
              <div className="space-y-2.5">
                {visible.map((t) => (
                  <TopicBar key={t.id} topic={t} total={totalSessions} />
                ))}
              </div>
            )}
          </Card>

          <Method>
            <p>
              Prompts are matched to topics by a fixed list of keywords, so the result shows a
              direction, not an exact count.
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

function TopicBar({ topic, total }: { topic: KnowledgeTopicRow; total: number }) {
  const share = total > 0 ? topic.sessionCount / total : 0;
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between text-sm">
        <span className="text-text">{topic.label}</span>
        <span className="text-xs text-text-2">
          {topic.sessionCount.toLocaleString()} sessions · {topic.userCount} developers ·{' '}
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
