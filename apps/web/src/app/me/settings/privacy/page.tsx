import { DeleteDataButton } from '@/components/me/DeleteDataButton';
import { PrivacyForm } from '@/components/me/PrivacyForm';
import { Card } from '@/components/ui';
import { currentUser, redirectToLogin } from '@/lib/auth';
import { getVisibilityPolicy } from '@/lib/visibility';

export const metadata = { title: 'Privacy · Settings' };

export const dynamic = 'force-dynamic';

export default async function SettingsPrivacyPage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  const policy = await getVisibilityPolicy(user.id);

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
            Request permanent deletion of all your data. This action cannot be undone. Your account,
            sessions, and transcripts will be scheduled for deletion.
          </p>
          <DeleteDataButton />
        </div>
      </section>
    </div>
  );
}
