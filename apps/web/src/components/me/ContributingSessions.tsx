import Link from 'next/link';
import { ArrowRightIcon } from '@/components/icons';
import { fmtDateTime, fmtDurationSec, fmtUsdSession } from '@/lib/fmt';

type OwnSession = {
  endedAt: Date | null;
  sessionId: string;
  startedAt: Date;
  totalCostUsd: number;
};

/**
 * The sessions behind a PR: the viewer's own as links, everyone else's as one
 * unlinked count. `/me/sessions/<id>` answers 404 for another person's session.
 */
export function ContributingSessions({
  otherCount,
  own,
}: {
  otherCount: number;
  own: OwnSession[];
}) {
  return (
    <div className="rounded-lg border border-border overflow-hidden">
      {own.map((s) => (
        <Link
          key={s.sessionId}
          href={`/me/sessions/${s.sessionId}`}
          className="group flex items-center justify-between px-4 py-3 border-b border-border-subtle last:border-0 hover:bg-surface-2 transition-colors"
        >
          <span className="font-mono text-sm text-text-2 group-hover:text-text">
            {fmtDateTime(s.startedAt)} UTC ·{' '}
            {fmtDurationSec(
              s.endedAt ? Math.round((s.endedAt.getTime() - s.startedAt.getTime()) / 1000) : null,
            )}{' '}
            · {fmtUsdSession(s.totalCostUsd)}
          </span>
          <span className="inline-flex items-center gap-1 text-xs text-text-3 group-hover:text-text-2">
            View <ArrowRightIcon />
          </span>
        </Link>
      ))}
      {otherCount > 0 && (
        <p className="px-4 py-3 text-sm text-text-3">
          {own.length > 0 ? 'Plus ' : ''}
          {otherCount.toLocaleString()} {otherCount === 1 ? 'session' : 'sessions'} by other
          contributors, or no longer available
        </p>
      )}
    </div>
  );
}
