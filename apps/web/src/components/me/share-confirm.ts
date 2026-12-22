/**
 * What the owner confirms before a share takes effect. The login comes first because GitHub vouches
 * for it, while anyone can choose their display name.
 */
export function shareConfirmMessage(
  formData: Pick<FormData, 'get'>,
  recipient: { displayName: string | null; githubLogin: string | null },
): string {
  const email = String(formData.get('email') ?? '').trim();
  const days = Number(formData.get('days'));
  const name = recipient.displayName ? ` (display name "${recipient.displayName}")` : '';
  const who = recipient.githubLogin
    ? `GitHub user @${recipient.githubLogin}${name}`
    : `an account with no GitHub login${name}`;
  return `${email} belongs to ${who}.\n\nGive them access to this session, including its transcript, for ${days} day${days === 1 ? '' : 's'}?`;
}
