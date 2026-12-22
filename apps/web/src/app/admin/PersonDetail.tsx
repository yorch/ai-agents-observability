import { personLabel } from '@ai-agents-observability/access';

type Person = { displayName: string | null; email: string | null; githubLogin: string | null };

/** What tells two people with one name apart: the display name and email their label hides. */
export function PersonDetail({ user }: { user: Person }) {
  const label = personLabel(user);
  const rest = [user.displayName, user.email].filter((v) => v && v !== label);
  return rest.length > 0 ? <span className="text-text-3">{rest.join(' · ')}</span> : null;
}
