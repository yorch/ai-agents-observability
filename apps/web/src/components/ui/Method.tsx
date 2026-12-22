import type { ReactNode } from 'react';

/**
 * How a number is worked out, for the reader who asks. The page says in one
 * plain line what a metric means; formulas, thresholds and statistical caveats
 * go in here.
 */
export function Method({
  children,
  className,
  summary = 'How this is calculated',
}: {
  children: ReactNode;
  className?: string | undefined;
  summary?: string;
}) {
  return (
    <details className={className}>
      <summary className="w-fit cursor-pointer text-xs text-text-2 hover:text-text">
        {summary}
      </summary>
      <div className="mt-2 max-w-prose space-y-2 text-xs text-text-2">{children}</div>
    </details>
  );
}
