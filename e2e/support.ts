import { expect, type Page } from '@playwright/test';
import { type Account, PASSWORD } from './data';

export const ACCESS_COOKIE = 'cc_access';

/**
 * Fills in the sign-in form on the current page and waits until the page it leads to has renewed
 * the session, which every page does once when it opens. Without that wait the renewal could put a
 * cookie back after a test took it away.
 */
export async function signIn(page: Page, account: Account): Promise<void> {
  await page.getByLabel('Email').fill(account.email);
  await page.getByLabel('Password').fill(PASSWORD);
  const signedIn = page.waitForResponse(
    (r) => r.url().endsWith('/api/auth/password') && r.status() === 200,
  );
  const renewed = page.waitForResponse(
    (r) => r.url().endsWith('/api/auth/refresh') && r.status() === 204,
  );
  await page.getByRole('button', { name: 'Sign in with email' }).click();
  await signedIn;
  await renewed;
}

/** What is left in the browser eight hours after sign-in: the refresh cookie, not the access one. */
export async function expireAccessCookie(page: Page): Promise<void> {
  const context = page.context();
  await context.clearCookies({ name: ACCESS_COOKIE });
  expect((await context.cookies()).map((c) => c.name)).not.toContain(ACCESS_COOKIE);
}
