/**
 * Team numbers follow the person, not the work: a session carries no team, so
 * everything a member does counts in each team they are on.
 */
export function TeamOverlapNote() {
  return (
    <p className="text-xs text-text-3">
      A person who is in two teams counts in both, with all of their sessions. Team totals can
      therefore add up to more than the org total.
    </p>
  );
}
