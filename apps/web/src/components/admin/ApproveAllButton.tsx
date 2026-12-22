'use client';

import { Button } from '@/components/ui/Button';

/** Submits the bulk approval after naming every request in it and how long the access lasts. */
export function ApproveAllButton({
  defaultHours,
  requests,
}: {
  defaultHours: number;
  /** One line per request: who gets access to what. */
  requests: string[];
}) {
  return (
    <Button
      type="submit"
      variant="secondary"
      size="sm"
      onClick={(e) => {
        const typed = e.currentTarget.form ? new FormData(e.currentTarget.form).get('hours') : null;
        const hours = Number(typed) > 0 ? Number(typed) : defaultHours;
        const message = `Give this access for ${hours} hour${hours === 1 ? '' : 's'}?\n\n${requests.join('\n')}\n\nThe people whose data it is can see each approval.`;
        if (!window.confirm(message)) {
          e.preventDefault();
        }
      }}
    >
      Approve all ({requests.length})
    </Button>
  );
}
