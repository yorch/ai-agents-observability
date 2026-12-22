/** Says that the asked dates were not used, and what the page shows instead. */
export function RangeProblem({ problem, shown }: { problem: string | null; shown: string }) {
  return problem ? (
    <p
      className="rounded-lg border border-warn-line bg-warn-soft px-4 py-3 text-sm text-warn"
      role="alert"
    >
      {problem} Showing {shown} instead.
    </p>
  ) : null;
}
