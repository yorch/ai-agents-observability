import { describe, expect, it } from 'bun:test';

import { claudeCodeAdapter, toEvent } from './claude-code';
import { conformanceErrors } from './conformance';

const base = {
  cwd: '/repo',
  session_id: '00000000-0000-0000-0000-0000000000aa',
};

describe('toEvent permission mode capture', () => {
  it("maps Claude Code's permission_mode into session_context.mode", () => {
    const ev = toEvent('pre-tool-use', {
      ...base,
      permission_mode: 'bypassPermissions',
      tool_name: 'Bash',
    });
    expect(ev.session_context.mode).toBe('bypass');
  });

  it('falls back to normal when no permission_mode is present', () => {
    const ev = toEvent('pre-tool-use', { ...base, tool_name: 'Read' });
    expect(ev.session_context.mode).toBe('normal');
  });

  it('does not duplicate permission_mode into metadata', () => {
    const ev = toEvent('pre-tool-use', {
      ...base,
      permission_mode: 'plan',
      tool_name: 'Read',
    });
    expect(ev.metadata.permission_mode).toBeUndefined();
    expect(ev.session_context.mode).toBe('plan');
  });
});

describe('toEvent notification classification', () => {
  it('derives notification_kind from the structured notification_type', () => {
    const ev = toEvent('notification', {
      ...base,
      message: 'Permission required: Bash command',
      notification_type: 'permission_prompt',
    });
    expect(ev.event_type).toBe('Notification');
    expect(ev.metadata.notification_kind).toBe('permission');
    // raw fields are preserved in metadata for forensics
    expect(ev.metadata.notification_type).toBe('permission_prompt');
  });

  it('classifies idle prompts', () => {
    const ev = toEvent('notification', {
      ...base,
      notification_type: 'idle_prompt',
    });
    expect(ev.metadata.notification_kind).toBe('idle');
  });

  it('does not attach notification_kind to non-notification events', () => {
    const ev = toEvent('post-tool-use', { ...base, tool_name: 'Edit' });
    expect(ev.metadata.notification_kind).toBeUndefined();
  });
});

// Claude Code reports a failed call through PostToolUseFailure INSTEAD of PostToolUse.
describe('claudeCodeAdapter tool outcomes', () => {
  const base = {
    cwd: '/home/dev/proj',
    session_id: '3f8c2a1e-9d47-4b6a-8c25-1e7f0a9b4d63',
    tool_input: { command: 'make' },
    tool_name: 'Bash',
    tool_use_id: 'toolu_01ABC',
  };
  const map = (kind: string, extra: Record<string, unknown>) =>
    claudeCodeAdapter.mapPayload(kind, { ...base, ...extra });

  it('maps a failure to PostToolUse with its exit code and none of its text', () => {
    const event = map('post-tool-use-failure', {
      duration_ms: 41,
      error: 'Exit code 2\nmake: *** [secret-target] Error 2',
      hook_event_name: 'PostToolUseFailure',
      is_interrupt: false,
    });
    expect(event.event_type).toBe('PostToolUse');
    expect(event.tool).toMatchObject({
      duration_ms: 41,
      exit_status: 2,
      tool_use_id: 'toolu_01ABC',
      was_interrupted: false,
    });
    expect(event.tool?.output_bytes).toBeGreaterThan(0);
    expect(JSON.stringify(event)).not.toContain('secret-target');
    expect(conformanceErrors(event)).toEqual([]);
  });

  it('is 1 when the error names no exit code', () => {
    const event = map('post-tool-use-failure', { error: 'File not found' });
    expect(event.tool).toMatchObject({ exit_status: 1, was_interrupted: false });
  });

  it('counts an interrupt as an interrupt, not as a failure', () => {
    for (const error of ['aborted', 'Exit code 137\nkilled']) {
      const event = map('post-tool-use-failure', { error, is_interrupt: true });
      expect(event.tool).toMatchObject({ exit_status: null, was_interrupted: true });
    }
  });

  it('is 0 for a success and unknown before the call ran', () => {
    expect(map('post-tool-use', { tool_response: 'ok' }).tool?.exit_status).toBe(0);
    expect(map('pre-tool-use', {}).tool?.exit_status).toBeNull();
  });

  it('reads the subagent type of an Agent call, as of its older name Task', () => {
    for (const tool_name of ['Agent', 'Task']) {
      const event = map('pre-tool-use', { tool_input: { subagent_type: 'Explore' }, tool_name });
      expect(event.tool).toMatchObject({ category: 'task', subagent_type: 'Explore' });
    }
  });
});
