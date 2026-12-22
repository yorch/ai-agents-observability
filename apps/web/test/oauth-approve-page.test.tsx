import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const CONF_ID = '917ae065-bc20-4c85-8fe1-028bcb440839';
const mocks = vi.hoisted(() => ({ getConfirmationForApproval: vi.fn() }));

vi.mock('@ai-agents-observability/oauth', async (orig) => ({
  ...(await orig<typeof import('@ai-agents-observability/oauth')>()),
  getConfirmationForApproval: mocks.getConfirmationForApproval,
}));
vi.mock('@/lib/auth', () => ({
  currentUser: async () => ({ id: 'u1', orgRole: 'ORG_ADMIN' }),
  redirectToLogin: vi.fn(),
}));
vi.mock('@/lib/config', () => ({ getConfig: () => ({ mcpPublicUrl: 'https://mcp.example.com' }) }));
vi.mock('@/lib/prisma', () => ({
  getPrisma: () => ({ oAuthClient: { findUnique: async () => ({ clientName: 'Client' }) } }),
}));

import ApprovePage from '../src/app/oauth/approve/page';

const ut = (value: string) => ({ untrusted: true, value });

async function render(diff: unknown[]): Promise<string> {
  mocks.getConfirmationForApproval.mockResolvedValue({
    approvalNonce: 'N',
    clientId: '00000000-0000-4000-8000-000000000001',
    expiresAt: new Date(Date.now() + 300_000),
    id: CONF_ID,
    summary: {
      diff,
      targets: ['grant-id-1'],
      title: 'Approve access grants',
      tool: 'admin_approve_grants',
      will_change: 'Give each listed person transcript access',
    },
    tool: 'admin_approve_grants',
  });
  return renderToStaticMarkup(await ApprovePage({ searchParams: Promise.resolve({ c: CONF_ID }) }));
}

beforeEach(() => vi.clearAllMocks());

describe('/oauth/approve', () => {
  it('shows every grant in full, the sentence and the targets, and offers Approve', async () => {
    const reason = `${'why '.repeat(200)}LAST-WORD`;
    const html = await render(
      Array.from({ length: 100 }, (_, i) => ({
        after: ut(i === 99 ? reason : `value-${i}.`),
        before: null,
        field: `grant fact ${i}`,
      })),
    );
    for (let i = 0; i < 99; i += 1) {
      expect(html).toContain(`value-${i}.`);
    }
    expect(html).toContain(reason);
    expect(html).toContain('Give each listed person transcript access');
    expect(html).toContain('grant-id-1');
    expect(html).not.toContain('untrusted');
    expect(html).toContain('value="approve"');
  });

  it('shows each grant as its own block, and an unchanged value once', async () => {
    const html = await render([
      { after: ut('repo-x'), before: ut('repo-x'), field: 'session' },
      { after: ut('ana'), before: null, field: 'grant 1 of 2: person' },
      { after: ut('why'), before: null, field: 'grant 1 of 2: reason' },
      { after: ut('ben'), before: null, field: 'grant 2 of 2: person' },
    ]);
    expect(html.match(/grant \d of 2/g)).toHaveLength(2);
    expect(html.match(/grant 1 of 2/g)).toHaveLength(1);
    expect(html.match(/repo-x/g)).toHaveLength(1);
    expect(html).toContain('ben');
  });

  it('offers only Deny when the change cannot be shown in full', async () => {
    const html = await render([{ after: ut('x'.repeat(5000)), before: null, field: 'f' }]);
    expect(html).toContain('cannot be shown in full');
    expect(html).not.toContain('value="approve"');
    expect(html).toContain('value="deny"');
  });
});
