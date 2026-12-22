import { describe, expect, it } from 'bun:test';

import { type CodexUsage, codexExitStatus, parseRolloutRecords, usageDelta } from './codex-rollout';

describe('parseRolloutRecords', () => {
  it('pairs a flat function_call with its output and counts bytes', () => {
    const { toolCalls } = parseRolloutRecords([
      { arguments: '{"command":"ls -la"}', call_id: 'c1', name: 'shell', type: 'function_call' },
      { call_id: 'c1', output: 'file-a\nfile-b\n', type: 'function_call_output' },
    ]);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.name).toBe('shell');
    expect(toolCalls[0]?.inputBytes).toBeGreaterThan(0);
    expect(toolCalls[0]?.outputBytes).toBeGreaterThan(0);
    expect(toolCalls[0]?.wasDenied).toBe(false);
  });

  it('unwraps the newer { type, payload } envelope', () => {
    const { toolCalls } = parseRolloutRecords([
      {
        payload: { arguments: '{}', call_id: 'x', name: 'apply_patch', type: 'function_call' },
        type: 'response_item',
      },
    ]);
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0]?.name).toBe('apply_patch');
  });

  it('flags a denied tool call from its output text', () => {
    const { toolCalls } = parseRolloutRecords([
      { arguments: '{}', call_id: 'c9', name: 'shell', type: 'function_call' },
      { call_id: 'c9', output: 'command rejected by user', type: 'function_call_output' },
    ]);
    expect(toolCalls[0]?.wasDenied).toBe(true);
  });

  it.each([
    ['exec command rejected by user', true],
    ['patch rejected by user', true],
    ['`rm -rf /` rejected: blocked by policy', true],
    ['user rejected MCP tool call', true],
    // The command ran: its exit status says so, whatever it printed.
    ['Exit code: 1\nWall time: 0 seconds\nOutput:\ncat: x: Permission denied', false],
    ['Exit code: 0\nWall time: 0 seconds\nOutput:\nrejected by user', false],
    ['{"output":"rejected by user","metadata":{"exit_code":0}}', false],
    // No status, but the words are the command's own.
    ['cat: /etc/shadow: Permission denied', false],
    ['3 connections were rejected by user agents', false],
    ['method not allowed', false],
  ])('denied is what Codex says, not what a command printed: %s', (output, denied) => {
    const { toolCalls } = parseRolloutRecords([
      { arguments: '{}', call_id: 'c', name: 'shell', type: 'function_call' },
      { call_id: 'c', output, type: 'function_call_output' },
    ]);
    expect(toolCalls[0]?.wasDenied).toBe(denied);
  });

  it('reads cumulative usage + model from a token_count event (info.total_token_usage)', () => {
    const { cumulativeUsage } = parseRolloutRecords([
      { model: 'gpt-5-codex', type: 'turn_context' },
      {
        info: {
          total_token_usage: { cached_input_tokens: 100, input_tokens: 1200, output_tokens: 300 },
        },
        type: 'token_count',
      },
    ]);
    expect(cumulativeUsage?.model).toBe('gpt-5-codex');
    expect(cumulativeUsage?.inputTokens).toBe(1200);
    expect(cumulativeUsage?.outputTokens).toBe(300);
    expect(cumulativeUsage?.cacheReadTokens).toBe(100);
  });

  it('reads a flat usage shape', () => {
    const { cumulativeUsage } = parseRolloutRecords([
      { input_tokens: 50, output_tokens: 10, type: 'token_count' },
    ]);
    expect(cumulativeUsage?.inputTokens).toBe(50);
    expect(cumulativeUsage?.outputTokens).toBe(10);
  });

  it('skips unrecognized records without throwing', () => {
    const { toolCalls, cumulativeUsage } = parseRolloutRecords([
      'not-an-object',
      null,
      { payload: { content: 'hi', role: 'assistant' }, type: 'message' },
      42,
    ]);
    expect(toolCalls).toHaveLength(0);
    expect(cumulativeUsage).toBeNull();
  });
});

describe('usageDelta', () => {
  const u = (input: number, output: number): CodexUsage => ({
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    inputTokens: input,
    model: 'gpt-5-codex',
    outputTokens: output,
  });

  it('returns the full current usage when there is no prior cursor', () => {
    expect(usageDelta(null, u(100, 20))).toEqual(u(100, 20));
  });

  it('subtracts the prior cumulative total (token_count is a running total)', () => {
    const delta = usageDelta(u(100, 20), u(180, 50));
    expect(delta?.inputTokens).toBe(80);
    expect(delta?.outputTokens).toBe(30);
  });

  it('re-baselines if the counter reset (new session reusing the cursor)', () => {
    // Clamping each field to zero instead would silently swallow every token
    // counted since the reset — the tokens are real, only the baseline is stale.
    const delta = usageDelta(u(500, 200), u(40, 10));
    expect(delta?.inputTokens).toBe(40);
    expect(delta?.outputTokens).toBe(10);
  });

  it('never emits negative tokens', () => {
    const delta = usageDelta(u(500, 200), u(40, 10));
    expect(delta?.inputTokens).toBeGreaterThanOrEqual(0);
    expect(delta?.outputTokens).toBeGreaterThanOrEqual(0);
  });

  it('returns null when there is no current usage', () => {
    expect(usageDelta(u(1, 1), null)).toBeNull();
  });
});

describe('codexExitStatus', () => {
  it('reads every shape Codex reports a status in', () => {
    expect(codexExitStatus('Exit code: 2\nWall time: 0.1 seconds\nOutput:\nboom')).toBe(2);
    expect(
      codexExitStatus('Chunk ID: a\nWall time: 0.1 seconds\nProcess exited with code 0\nOutput:\n'),
    ).toBe(0);
    expect(codexExitStatus('{"output":"x","metadata":{"exit_code":127}}')).toBe(127);
    expect(codexExitStatus({ content: [], isError: true })).toBe(1);
  });

  it('is null when there is none, and never reads the command’s own output', () => {
    expect(codexExitStatus('make: *** Error 2')).toBeNull();
    expect(
      codexExitStatus(
        'Wall time: 1 seconds\nProcess running with session ID 7\nOutput:\nProcess exited with code 3',
      ),
    ).toBeNull();
    expect(codexExitStatus('{"exit_code": oops')).toBeNull();
    expect(codexExitStatus(null)).toBeNull();
  });

  it('lands on the parsed tool call', () => {
    const { toolCalls } = parseRolloutRecords([
      { arguments: '{}', call_id: 'c1', name: 'shell', type: 'function_call' },
      {
        call_id: 'c1',
        output: 'Exit code: 1\nWall time: 0 seconds\nOutput:\n',
        type: 'function_call_output',
      },
    ]);
    expect(toolCalls[0]?.exitStatus).toBe(1);
  });
});
