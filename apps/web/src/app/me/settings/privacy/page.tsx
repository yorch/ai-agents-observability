import { getPendingDeletion } from '@ai-agents-observability/queries/page-queries/me';
import { DeleteDataButton } from '@/components/me/DeleteDataButton';
import { PrivacyForm } from '@/components/me/PrivacyForm';
import { Card } from '@/components/ui';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { fmtDateTime } from '@/lib/fmt';
import '@/lib/queries-config';
import { getVisibilityPolicy } from '@/lib/visibility';

export const metadata = { title: 'Privacy · Settings' };

export const dynamic = 'force-dynamic';

export default async function SettingsPrivacyPage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const [policy, deletionRequestedAt] = await Promise.all([
    getVisibilityPolicy(user.id),
    getPendingDeletion(user.id),
  ]);

  return (
    <div className="space-y-8 max-w-lg">
      <div>
        <h2 className="font-display text-lg font-semibold text-text">Privacy</h2>
        <p className="mt-0.5 text-sm text-text-2">
          Control what data is shared with your team and organization.
        </p>
      </div>

      <section className="space-y-3">
        <h3 className="text-sm font-medium text-text-2">Data sharing</h3>
        <PrivacyForm
          initialPolicy={
            policy
              ? {
                  allowJudgeAnalysis: policy.allowJudgeAnalysis,
                  shareMetadataWithOrg: policy.shareMetadataWithOrg,
                  shareMetadataWithTeam: policy.shareMetadataWithTeam,
                  shareTranscriptsWithOrg: policy.shareTranscriptsWithOrg,
                  shareTranscriptsWithTeam: policy.shareTranscriptsWithTeam,
                }
              : null
          }
        />
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-medium text-text-2">Pause data collection</h3>
        <Card contentClassName="space-y-2">
          <p className="text-sm text-text-2">
            Run the following command to temporarily pause telemetry from your local machine:
          </p>
          <pre className="rounded-md bg-surface-2 px-4 py-3 text-sm font-mono text-text overflow-x-auto">
            aiot pause
          </pre>
          <p className="text-xs text-text-3">
            Run <code className="font-mono">aiot resume</code> to re-enable.
          </p>
        </Card>
      </section>

      <section className="space-y-3">
        <h3 className="text-sm font-medium text-crit">Danger zone</h3>
        <div className="rounded-lg border border-crit-line bg-crit-soft p-4 space-y-3">
          <p className="text-sm text-text-2">
            Ask for permanent deletion of your account, sessions and transcripts. You can cancel
            until the deletion runs, not after. Pull requests and tickets read from GitHub and Jira
            stay, with the names those services show.
          </p>
          <DeleteDataButton
            requestedAt={deletionRequestedAt ? `${fmtDateTime(deletionRequestedAt)} UTC` : null}
          />
        </div>
      </section>
    </div>
  );
}
