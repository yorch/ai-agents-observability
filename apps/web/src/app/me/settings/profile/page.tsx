import { ProfileForm } from '@/components/me/ProfileForm';
import { currentUser, redirectToLogin } from '@/lib/auth';

export const metadata = { title: 'Profile · Settings' };

export const dynamic = 'force-dynamic';

export default async function SettingsProfilePage() {
  const user = await currentUser();
  if (!user) {
    return redirectToLogin();
  }

  return (
    <div className="space-y-6 max-w-lg">
      <div>
        <h2 className="font-display text-lg font-semibold text-text">Profile</h2>
        <p className="mt-0.5 text-sm text-text-2">How you appear to your team.</p>
      </div>
      <ProfileForm
        initialDisplayName={user.displayName}
        email={user.email}
        githubLogin={user.githubLogin}
      />
    </div>
  );
}
