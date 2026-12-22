import { Badge } from '@/components/ui';

/**
 * Pull-request state. `merged` keeps the purple GitHub has trained everyone to
 * read as merged — a domain colour with its own token, not a chart series slot
 * that would move the next time the series palette is re-tuned.
 */
export function PrStateBadge({ state: stored }: { state: string }) {
  const state = stored.toLowerCase(); // stored as OPEN, CLOSED, MERGED
  if (state === 'merged') {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full border border-merged-line bg-merged-soft px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-merged">
        <span className="h-1 w-1 shrink-0 rounded-full bg-current" />
        merged
      </span>
    );
  }
  const tone = state === 'open' ? 'good' : state === 'closed' ? 'crit' : 'neutral';
  return <Badge tone={tone}>{state}</Badge>;
}

/** What stands in for the cost of a pull request that has none: it is counted at the merge. */
export function noPrCost(state: string): { cell: string; text: string } {
  if (state === 'OPEN') {
    return {
      cell: 'after merge',
      text: 'The cost is counted when this PR is merged. Check back then.',
    };
  }
  return state === 'CLOSED'
    ? {
        cell: 'not merged',
        text: 'This PR was closed without being merged, so no cost was counted for it.',
      }
    : { cell: '—', text: 'No sessions were linked to this PR.' };
}
