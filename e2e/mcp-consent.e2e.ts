import { expect, test } from '@playwright/test';
import { ACCOUNTS, APPROVER_SESSION } from './data';
import { connectAgent } from './mcp-client';
import { signIn } from './support';

test('an agent can use what was approved on the consent page, and only that', async ({ page }) => {
  const agent = await connectAgent('me:read me:write');
  await page.goto(agent.authorizeUrl);
  await signIn(page, ACCOUNTS.connector);
  await expect(page.getByText('E2E agent')).toBeVisible();
  await page.getByRole('checkbox', { name: /me:read/ }).check();
  await expect(page.getByRole('checkbox', { name: /me:write/ })).not.toBeChecked();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Back at the agent')).toBeVisible();

  const code = (await agent.callback()).get('code');
  const mcp = await agent.signIn(code as string);
  expect(agent.grantedScope()).toBe('me:read');
  const tools = (await mcp.listTools()).tools.map((t) => t.name);
  expect(tools).toContain('me_get_profile');
  expect(tools).not.toContain('me_update_profile');
  await agent.close();
});

test('a denied agent gets no code', async ({ page }) => {
  const agent = await connectAgent('me:read');
  await page.goto(agent.authorizeUrl);
  await signIn(page, ACCOUNTS.connector);
  await page.getByRole('button', { name: 'Deny' }).click();
  await expect(page.getByText('Back at the agent')).toBeVisible();

  const answer = await agent.callback();
  expect(answer.get('error')).toBe('access_denied');
  expect(answer.has('code')).toBe(false);
  await agent.close();
});

test('a sensitive change is applied only after its approval on the web', async ({ page }) => {
  const agent = await connectAgent('me:privacy');
  await page.goto(agent.authorizeUrl);
  await signIn(page, ACCOUNTS.approver);
  await page.getByRole('checkbox', { name: /me:privacy/ }).check();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Back at the agent')).toBeVisible();
  await agent.signIn((await agent.callback()).get('code') as string);

  const share = {
    days: 1,
    recipient_email: ACCOUNTS.recipient.email,
    session_id: APPROVER_SESSION,
  };
  const preview = await agent.call('me_share_session', { ...share, confirm: false });
  const { approval_url, confirm_token } = preview.structuredContent as Record<string, string>;
  const apply = () => agent.call('me_share_session', { ...share, confirm: true, confirm_token });
  const early = await apply();
  expect(early.isError).toBe(true);
  expect(early.content[0]?.text).toContain('approval_required');

  await page.goto(approval_url as string);
  await expect(page.getByText(ACCOUNTS.recipient.email)).toBeVisible();
  await page.getByRole('button', { name: 'Approve' }).click();
  await expect(page.getByText('Return to your agent')).toBeVisible();
  expect((await apply()).structuredContent).toMatchObject({ status: 'applied' });
  await agent.close();
});
