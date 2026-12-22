/**
 * The only data these tests rely on. `run.ts` writes it, the tests read it.
 *
 * One account per test that signs in: signing out ends every web session of an account, so two
 * tests on the same account could break each other.
 */

export const PASSWORD = 'e2e-only-password';

const account = (key: string) => ({ email: `${key}@e2e.example.com`, name: `E2E ${key}` });

export const ACCOUNTS = {
  approver: account('approver'),
  connector: account('connector'),
  leaver: account('leaver'),
  owner: account('owner'),
  recipient: account('recipient'),
  returner: account('returner'),
  tabs: account('tabs'),
} as const;

export type Account = (typeof ACCOUNTS)[keyof typeof ACCOUNTS];

/** One session each, for the two tests that share one. */
export const SESSIONS = [
  { id: '0e2e0000-0000-4000-8000-000000000001', owner: ACCOUNTS.owner },
  { id: '0e2e0000-0000-4000-8000-000000000002', owner: ACCOUNTS.approver },
] as const;

export const OWNER_SESSION = SESSIONS[0].id;
export const APPROVER_SESSION = SESSIONS[1].id;
