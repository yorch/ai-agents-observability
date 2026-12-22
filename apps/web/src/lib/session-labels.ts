export const SESSION_STATUSES = [
  'ACTIVE',
  'COMPLETED',
  'CRASHED',
  'TIMED_OUT',
  'ABANDONED',
] as const;

/** A stored enum value as words: `TIMED_OUT` and `accept_edits` read "Timed out", "Accept edits". */
export function enumLabel(value: string): string {
  const words = value.toLowerCase().replaceAll('_', ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}
