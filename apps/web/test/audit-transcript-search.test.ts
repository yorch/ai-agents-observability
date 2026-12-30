import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/audit', () => ({
  AuditAction: { VIEW_TRANSCRIPT: 'VIEW_TRANSCRIPT' },
  writeAuditLog: vi.fn(),
}));

import type { AuditParams } from '@/lib/audit';
import { auditTranscriptSearch } from '@/lib/audit-transcript-search';

const ME = 'user-me';

describe('auditTranscriptSearch', () => {
  it('writes one VIEW_TRANSCRIPT row per distinct session, against its owner', async () => {
    const write = vi.fn(async () => true);
    const ok = await auditTranscriptSearch(
      ME,
      [
        { ownerUserId: 'user-a', sessionId: 's1' },
        { ownerUserId: 'user-a', sessionId: 's1' },
        { ownerUserId: 'user-b', sessionId: 's2' },
      ],
      write,
    );
    expect(ok).toBe(true);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledWith({
      action: 'VIEW_TRANSCRIPT',
      actorUserId: ME,
      targetSessionId: 's1',
      targetUserId: 'user-a',
    });
    expect(write).toHaveBeenCalledWith(
      expect.objectContaining({ targetSessionId: 's2', targetUserId: 'user-b' }),
    );
  });

  it("does not audit the viewer's own sessions", async () => {
    const write = vi.fn(async () => true);
    expect(await auditTranscriptSearch(ME, [{ ownerUserId: ME, sessionId: 's1' }], write)).toBe(
      true,
    );
    expect(write).not.toHaveBeenCalled();
  });

  it('reports failure when any row could not be written, so the page shows nothing', async () => {
    const write = vi.fn(async (p: AuditParams) => p.targetSessionId !== 's2');
    const ok = await auditTranscriptSearch(
      ME,
      [
        { ownerUserId: 'user-a', sessionId: 's1' },
        { ownerUserId: 'user-b', sessionId: 's2' },
      ],
      write,
    );
    expect(ok).toBe(false);
  });
});
