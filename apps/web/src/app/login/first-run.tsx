import { Card } from '@/components/ui/Card';

const GUIDE_URL =
  'https://github.com/yorch/ai-agents-observability/blob/main/docs/deploy/README.md#first-user-and-first-admin';

const PRE =
  'overflow-x-auto whitespace-pre-wrap rounded-md bg-surface-2 px-3 py-2 font-mono text-xs text-text [overflow-wrap:anywhere]';

/** Shown instead of the email form while nobody has an account: it could not sign anyone in. */
export function FirstRun({ github }: { github: boolean }) {
  return (
    <Card title="Create the first account" contentClassName="space-y-3 text-sm text-text-2">
      <p>This is a new install and nobody has an account yet. On the server, run:</p>
      <pre className={PRE}>just prod-user --email you@example.com --role org-admin</pre>
      <p>or, from a source checkout:</p>
      <pre className={PRE}>
        bun run scripts/create-password-user.ts --email you@example.com --role org-admin
      </pre>
      <p>It asks for a password and makes you the org admin. Then reload this page.</p>
      {github && (
        <p>
          You can also sign in with GitHub first, then run it with{' '}
          <code className="font-mono text-xs">--github-login</code> instead of{' '}
          <code className="font-mono text-xs">--email</code> to become the org admin.
        </p>
      )}
      <p>
        <a
          href={GUIDE_URL}
          className="text-accent hover:underline"
          target="_blank"
          rel="noopener noreferrer"
        >
          Setup guide, including Kubernetes
        </a>
      </p>
    </Card>
  );
}
