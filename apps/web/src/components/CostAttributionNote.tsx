import { cx, Method } from '@/components/ui';
import type { AttributionCoverage } from '@/lib/attribution-coverage';
import { fmtPct } from '@/lib/fmt';

/**
 * The caption that has to sit under every attributed-cost table (P14-004).
 *
 * It carries three things a reader cannot get from the numbers themselves:
 *
 * 1. **What the two columns mean.** "Turn share" is the issuing turn's cost
 *    split across the tool calls it made; "Downstream" is the input-side cost
 *    that tool's output added to the *following* turn.
 * 2. **That they are not additive.** They are two readings of the same dollars,
 *    so a reader who mentally sums the columns gets a number that double-counts.
 *    Saying so in the caption is cheaper than every future reader rediscovering
 *    it, and this is the one place both columns are visible at once.
 * 3. **Coverage.** Attribution requires per-turn linkage from the agent adapter.
 *    Without it the columns are NULL and render as a dash. A page that showed
 *    "$0.00" instead would be presenting a gap in capture as a measurement —
 *    exactly the fiction this work exists to remove — so the fraction of
 *    sessions that *can* be attributed is stated next to the numbers.
 *
 * Shared by /org, /team and /me because the claim is identical on all three and
 * three copies of a caption about money is three chances to drift.
 */
export function CostAttributionNote({
  className,
  coverage,
}: {
  className?: string;
  coverage: AttributionCoverage;
}) {
  return (
    <div className={cx('space-y-2', className)}>
      <p className="text-xs text-text-2">
        Turn share and Downstream are two views of the same cost. Do not add them together.{' '}
        <CoverageSentence coverage={coverage} />
      </p>
      <Method summary="How turn share and downstream are calculated">
        <p>
          <span className="text-text">Turn share</span> divides the cost of each assistant turn
          evenly across the tool calls that turn made.
        </p>
        <p>
          <span className="text-text">Downstream</span> is what a tool&rsquo;s output added to the
          input of the next turn. It is split by output size, so it is an approximation: bytes stand
          in for tokens.
        </p>
      </Method>
    </div>
  );
}

function CoverageSentence({ coverage }: { coverage: AttributionCoverage }) {
  if (coverage.totalSessions === 0 || coverage.ratio === null) {
    return <>No sessions in this period.</>;
  }
  if (coverage.linkedSessions === 0) {
    return (
      <>
        No agent reported which turn made which call in this period, so every figure reads
        &ldquo;—&rdquo;. That means not measured, not zero.
      </>
    );
  }
  return (
    <>
      They cover{' '}
      <span className="font-mono">
        {coverage.linkedSessions.toLocaleString()} of {coverage.totalSessions.toLocaleString()}
      </span>{' '}
      sessions ({fmtPct(coverage.ratio)}).{' '}
      {coverage.linkedSessions < coverage.totalSessions &&
        ' The rest read \u201c\u2014\u201d: not measured, not zero.'}
    </>
  );
}
