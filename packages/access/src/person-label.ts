export function personLabel(p: {
  displayName?: string | null;
  email?: string | null;
  githubLogin?: string | null;
}): string {
  return p.githubLogin || p.displayName || p.email || 'Unknown person';
}
