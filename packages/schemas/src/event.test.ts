import { describe, expect, it } from 'vitest';

import { EventSchema } from './event';

const BASE = {
  agent_type: 'CODEX',
  client: { claude_code_version: '1.0.0', hostname_hash: 'abc123', os: 'linux' },
  event_id: '01906a44-0000-7000-8000-000000000001',
  metadata: { dropped_events: 2 },
  schema_version: 1,
  session_context: { cwd: '/x', git: null, is_resume: false, mode: 'normal' },
  session_id: '01906a44-0000-7000-8000-000000000000',
  ts: '2026-01-01T00:00:00Z',
  user_id_claim: '00000000-0000-0000-0000-000000000001',
};

describe('EventSchema', () => {
  it('accepts the hook drop report for any agent', () => {
    const r = EventSchema.safeParse({ ...BASE, event_type: 'HookEventsDropped' });
    expect(r.success, JSON.stringify(r.error?.issues)).toBe(true);
  });

  it('still rejects an event type it does not know', () => {
    expect(EventSchema.safeParse({ ...BASE, event_type: 'Nope' }).success).toBe(false);
  });
});
