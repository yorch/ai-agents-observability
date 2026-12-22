import { expect, type Page, test } from '@playwright/test';
import { ACCOUNTS } from './data';
import { ACCESS_COOKIE, expireAccessCookie, signIn } from './support';

const AUDIT = '/me/settings/audit?days=7';

const auditHeading = (page: Page) => page.getByRole('heading', { exact: true, name: 'Audit log' });
const signInButton = (page: Page) => page.getByRole('button', { name: 'Sign in with email' });

test('an expired access cookie does not ask for the password again', async ({ page }) => {
  await page.goto(AUDIT);
  await expect(page).toHaveURL(`/login?next=${encodeURIComponent(AUDIT)}`);
  await signIn(page, ACCOUNTS.returner);
  await expect(page).toHaveURL(AUDIT);
  await expect(auditHeading(page)).toBeVisible();

  await expireAccessCookie(page);
  await page.goto(AUDIT);
  await expect(auditHeading(page)).toBeVisible();
  await expect(page).toHaveURL(AUDIT);
});

test('several tabs reopened together all stay signed in', async ({ context, page }) => {
  await page.goto('/login');
  await signIn(page, ACCOUNTS.tabs);
  await expireAccessCookie(page);
  await page.close();

  // They all present the same single-use refresh token.
  const paths = [AUDIT, '/me/settings/profile', '/me/grants', '/me/settings/tokens'];
  const tabs = await Promise.all(paths.map(() => context.newPage()));
  await Promise.all(tabs.map((tab, i) => tab.goto(paths[i] as string)));
  for (const [i, tab] of tabs.entries()) {
    await expect(tab).toHaveURL(paths[i] as string);
    await expect(tab.getByRole('button', { name: 'Sign out' })).toBeVisible();
  }

  // A refresh token presented twice ends the session, so this shows that none was.
  await expireAccessCookie(tabs[0] as Page);
  const later = await context.newPage();
  await later.goto(AUDIT);
  await expect(auditHeading(later)).toBeVisible();
});

test('signing out ends the session, also for a copy of its cookies', async ({ browser, page }) => {
  await page.goto('/login');
  await signIn(page, ACCOUNTS.leaver);
  const copied = await page.context().cookies();
  expect(copied.map((c) => c.name)).toContain(ACCESS_COOKIE);
  const thief = await browser.newContext({ storageState: { cookies: copied, origins: [] } });
  // An open page asks for a renewal by itself and leaves when that is refused, which would hide a
  // server that still accepts the old access cookie.
  await thief.route('**/api/auth/refresh', (route) => route.abort());
  const thiefPage = await thief.newPage();
  await thiefPage.goto(AUDIT);
  // The copy works while the session does, or the check below would prove nothing.
  await expect(auditHeading(thiefPage)).toBeVisible();

  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(signInButton(page)).toBeVisible();
  await page.goto(AUDIT);
  await expect(signInButton(page)).toBeVisible();

  await thiefPage.goto(AUDIT);
  await expect(signInButton(thiefPage)).toBeVisible();
  await thief.close();
});
