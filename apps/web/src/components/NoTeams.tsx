import { EmptyState } from '@/components/ui/EmptyState';

/** The empty state of every page that lists teams. They are never created here. */
export function NoTeams() {
  return (
    <EmptyState title="No teams yet">
      Teams come from GitHub. They appear when a member signs in with GitHub, or when the team sync
      job runs with <code className="font-mono text-xs">GITHUB_SYNC_TOKEN</code> set. Accounts that
      only use email and password have no teams.
    </EmptyState>
  );
}
