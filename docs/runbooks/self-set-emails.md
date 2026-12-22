# Runbook: Clear Self-Set Email Addresses

Run this once after upgrading from v3.3.0 or older.

## Why

Up to v3.3.0 anyone could set their profile email to any unused address, with no check that they
owned it. If Mallory claimed `carol@corp.com`:

- sessions shared with that address went to Mallory;
- Carol could not have the address on her own account.

Newer versions take the address from GitHub and do not let users edit it. They do not touch
addresses that were already claimed, so those have to be cleared.

## Steps

Upgrade first: while the old version runs, addresses can be claimed again. Then, from a checkout
of this repository that can reach the database:

```bash
# Report only. Changes nothing.
DATABASE_URL=postgres://... bun run scripts/clear-self-set-emails.ts

# Clear the GitHub accounts in the report.
DATABASE_URL=postgres://... bun run scripts/clear-self-set-emails.ts --apply
```

A cleared account keeps working, and stays signed in. GitHub fills the address in at the next
sign-in, if the person has one that is visible there. Until then, nobody can share a session with
them by email.

The report has three parts:

| Part | What to do |
|---|---|
| GitHub accounts | Nothing: `--apply` clears them. |
| Other accounts | Check each by hand. They have a password and sign in with this address, or have no GitHub identity, so the script never changes them. If the address belongs to someone else, set the right one: `UPDATE users SET email = 'right@corp.com' WHERE id = '...';` (lowercase). |
| Not listed | Versions before v3.3.0 did not record profile changes, so nothing shows who set these addresses. If you ran one of those versions, `--include-unrecorded` treats all of them as self-set. This is safe for GitHub accounts, but everyone in it has to sign in again before they can be shared with by email. |

## Shares that already went to the wrong person

Clearing an address does not end the shares it received. The report marks accounts that can open
shared sessions right now. To see which, and who shared them:

```sql
SELECT g.id, g.target_session_id, owner.github_login AS shared_by, g.expires_at
FROM access_grants g
LEFT JOIN users owner ON owner.id = g.granted_by_user_id
WHERE g.grantee_user_id = '<account id>'
  AND g.target_session_id IS NOT NULL
  AND g.granted_at IS NOT NULL AND g.revoked_at IS NULL AND g.expires_at > now();
```

Ask the owner to revoke the share from the session's **Share** menu, or end it with
`UPDATE access_grants SET revoked_at = now() WHERE id = '<grant id>';`. Shares last at most 30 days.
