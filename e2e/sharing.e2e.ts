import { expect, type Page, test } from '@playwright/test';
import { ACCOUNTS, OWNER_SESSION } from './data';
import { signIn } from './support';

const { owner, recipient } = ACCOUNTS;

test('a shared session opens for the recipient until the owner revokes it', async ({
  browser,
  page,
}) => {
  const theirs = await browser.newContext();
  const recipientPage = await theirs.newPage();
  const refused = (p: Page) => p.getByRole('heading', { name: 'Session not found' });

  await recipientPage.goto(`/org/sessions/${OWNER_SESSION}`);
  await signIn(recipientPage, recipient);
  await expect(refused(recipientPage)).toBeVisible();

  await page.goto(`/me/sessions/${OWNER_SESSION}`);
  await signIn(page, owner);
  const asked: string[] = [];
  page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    return dialog.accept();
  });
  await page.getByRole('button', { name: 'Share' }).click();
  const dialog = page.getByRole('dialog', { name: 'Share session' });
  await dialog.getByLabel('Recipient email').fill(recipient.email);
  await dialog.getByRole('button', { name: 'Share' }).click();
  await expect(dialog.getByText(`Shared with ${recipient.email}`)).toBeVisible();
  expect(asked).toEqual([expect.stringContaining(recipient.name)]);
  const link = await dialog.getByLabel('Link to send').inputValue();

  await recipientPage.goto(link);
  await expect(
    recipientPage.getByText(`${owner.name} shared this session with you until`),
  ).toBeVisible();

  // The view is recorded after the page is sent, so it may need a second look.
  const view = page
    .getByRole('row')
    .filter({ hasText: recipient.name })
    .filter({ hasText: 'viewed session data' });
  await expect(async () => {
    await page.goto('/me/settings/audit');
    await expect(view.first()).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 10_000 });

  await page.goto(`/me/sessions/${OWNER_SESSION}`);
  await page.getByRole('button', { name: 'Share' }).click();
  await dialog.getByRole('button', { name: `Revoke access for ${recipient.name}` }).click();
  await expect(dialog.getByText('Access revoked.')).toBeVisible();

  await recipientPage.goto(link);
  await expect(refused(recipientPage)).toBeVisible();
  await theirs.close();
});
