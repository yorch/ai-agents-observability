import { describe, expect, it } from 'vitest';
import {
  computeStats,
  conversationText,
  createLineSplitter,
  createTranscriptParser,
  MAX_LINE_CHARS,
  type ParsedLine,
  type TranscriptParser,
} from './transcript-parser';

function parse(obj: unknown, parser: TranscriptParser = createTranscriptParser()): ParsedLine {
  const [line] = parser.line(JSON.stringify(obj));
  if (!line) {
    throw new Error('no line');
  }
  return line;
}

/** The whole transcript, one record per line, as `role: text` for conversation lines. */
function read(records: unknown[]): ParsedLine[] {
  const parser = createTranscriptParser();
  return [...records.flatMap((r) => parser.line(JSON.stringify(r))), ...parser.end()];
}

function conversation(lines: ParsedLine[]): string[] {
  return lines.flatMap((l) => {
    const c = conversationText(l);
    return c ? [`${c.role}: ${c.text}`] : [];
  });
}

describe('Claude Code user lines', () => {
  it('treats string content as a user message', () => {
    const line = parse({ message: { content: 'hi', role: 'user' }, type: 'user' });
    expect(line).toMatchObject({ content: 'hi', kind: 'user-message' });
  });

  // The shape the hook's Claude importer maps to UserPromptSubmit
  // (apps/hook/src/lib/import-synth.test.ts makeUserTextArrayEntry). It used to
  // fall through to `metadata`, which Conversation view hides.
  it('treats text-only array content as a user message', () => {
    const line = parse({
      message: { content: [{ text: 'hi', type: 'text' }], role: 'user' },
      timestamp: '2026-11-03T20:19:05.000Z',
      type: 'user',
    });
    expect(line).toMatchObject({
      content: 'hi',
      kind: 'user-message',
      timestamp: '2026-11-03T20:19:05.000Z',
    });
  });

  it('joins several text blocks', () => {
    const line = parse({
      message: {
        content: [
          { text: 'Hello, can you help me?', type: 'text' },
          { text: 'Another text block', type: 'text' },
        ],
      },
      type: 'user',
    });
    expect(line).toMatchObject({
      content: 'Hello, can you help me?\n\nAnother text block',
      kind: 'user-message',
    });
  });

  it('keeps tool-results when a line has results, resolving the tool name', () => {
    const parser = createTranscriptParser();
    parse(
      {
        message: { content: [{ id: 'tu1', input: {}, name: 'Read', type: 'tool_use' }] },
        type: 'assistant',
      },
      parser,
    );
    const line = parse(
      {
        message: {
          content: [{ content: 'boom', is_error: true, tool_use_id: 'tu1', type: 'tool_result' }],
        },
        type: 'user',
      },
      parser,
    );
    expect(line.kind).toBe('tool-results');
    if (line.kind !== 'tool-results') {
      return;
    }
    expect(line.results).toEqual([
      { content: 'boom', isError: true, tool_use_id: 'tu1', toolName: 'Read', type: 'tool_result' },
    ]);
    expect(line.note).toBeUndefined();
  });

  it('keeps the text of a mixed text + tool_result line as a note rather than dropping it', () => {
    const line = parse({
      message: {
        content: [
          { content: 'ok', tool_use_id: 'x', type: 'tool_result' },
          { text: '[Request interrupted by user]', type: 'text' },
        ],
      },
      type: 'user',
    });
    expect(line).toMatchObject({ kind: 'tool-results', note: '[Request interrupted by user]' });
  });

  it('treats isMeta user lines as metadata, not prompts', () => {
    expect(
      parse({
        isMeta: true,
        message: { content: [{ text: 'Caveat: ...', type: 'text' }] },
        type: 'user',
      }).kind,
    ).toBe('metadata');
    expect(parse({ isMeta: true, message: { content: 'injected' }, type: 'user' }).kind).toBe(
      'metadata',
    );
  });

  it('maps interrupt markers to the muted note shape, not a prompt', () => {
    for (const text of [
      '[Request interrupted by user]',
      '[Request interrupted by user for tool use]',
    ]) {
      expect(parse({ message: { content: [{ text, type: 'text' }] }, type: 'user' })).toMatchObject(
        {
          kind: 'tool-results',
          note: text,
          results: [],
        },
      );
      expect(parse({ message: { content: text }, type: 'user' }).kind).toBe('tool-results');
    }
    expect(
      parse({
        message: { content: [{ text: 'interrupted by user, please redo', type: 'text' }] },
        type: 'user',
      }).kind,
    ).toBe('user-message');
  });

  it('leaves an array with no text and no results as metadata', () => {
    expect(parse({ message: { content: [] }, type: 'user' }).kind).toBe('metadata');
    expect(
      parse({ message: { content: [{ text: '   ', type: 'text' }, null] }, type: 'user' }).kind,
    ).toBe('metadata');
  });

  it('returns metadata for unparseable lines', () => {
    expect(createTranscriptParser().line('{nope')[0]).toMatchObject({
      kind: 'metadata',
      lineType: 'unparseable',
    });
  });
});

describe('computeStats', () => {
  it('counts the usage of a message once, however many lines it takes', () => {
    const line = (id: string, output: number) => ({
      message: {
        content: [{ text: 'x', type: 'text' }],
        id,
        usage: { cache_read_input_tokens: 5, input_tokens: 1, output_tokens: output },
      },
      type: 'assistant',
    });
    const lines = read([line('m1', 100), line('m1', 100), line('m1', 120), line('m2', 7)]);
    expect(computeStats(lines).outputTokens).toBe(127);
    expect(lines[1]).not.toHaveProperty('usage');
  });

  it('counts array-content prompts as user turns', () => {
    const parser = createTranscriptParser();
    const lines = [
      { message: { content: 'first' }, type: 'user' },
      {
        message: {
          content: [
            { text: 'ok', type: 'text' },
            { id: 't', input: {}, name: 'Bash', type: 'tool_use' },
          ],
          model: 'm',
          usage: { input_tokens: 1, output_tokens: 7 },
        },
        type: 'assistant',
      },
      {
        message: { content: [{ content: 'r', tool_use_id: 't', type: 'tool_result' }] },
        type: 'user',
      },
      { message: { content: [{ text: 'second', type: 'text' }] }, type: 'user' },
      { summary: 's', type: 'summary' },
    ].map((o) => parse(o, parser));
    const stats = computeStats(lines);
    expect(stats.userTurns).toBe(2);
    expect(stats.assistantTurns).toBe(1);
    expect(stats.toolCalls).toBe(1);
    expect(stats.outputTokens).toBe(7);
    expect(stats.models).toEqual(['m']);
  });
});

const AT = '2026-08-27T16:52:16.000Z';

describe('every agent shape the hook uploads', () => {
  it('Codex: keeps response items, drops the event_msg copies and the injected context', () => {
    const lines = read([
      { payload: { cwd: '/r', session_id: 's' }, timestamp: AT, type: 'session_meta' },
      { payload: { model: 'gpt-5.3-codex' }, timestamp: AT, type: 'turn_context' },
      {
        payload: {
          content: [{ text: '<environment_context>\n x', type: 'input_text' }],
          role: 'user',
          type: 'message',
        },
        timestamp: AT,
        type: 'response_item',
      },
      {
        payload: {
          content: [{ text: 'fix the bug', type: 'input_text' }],
          role: 'user',
          type: 'message',
        },
        timestamp: AT,
        type: 'response_item',
      },
      { payload: { message: 'fix the bug', type: 'user_message' }, type: 'event_msg' },
      {
        payload: {
          arguments: '{"path":"a"}',
          call_id: 'c1',
          name: 'read',
          type: 'function_call',
        },
        timestamp: AT,
        type: 'response_item',
      },
      {
        payload: {
          call_id: 'c1',
          output: '{"output":"boom","metadata":{"exit_code":1}}',
          type: 'function_call_output',
        },
        timestamp: AT,
        type: 'response_item',
      },
      {
        payload: {
          content: [{ text: 'done', type: 'output_text' }],
          role: 'assistant',
          type: 'message',
        },
        timestamp: AT,
        type: 'response_item',
      },
    ]);
    expect(conversation(lines)).toEqual(['user: fix the bug', 'assistant: done']);
    expect(lines[5]).toMatchObject({
      blocks: [{ input: { path: 'a' }, name: 'read', type: 'tool_use' }],
      model: 'gpt-5.3-codex',
      timestamp: AT,
    });
    expect(lines[6]).toMatchObject({
      kind: 'tool-results',
      results: [{ content: 'boom', isError: true, toolName: 'read' }],
    });
  });

  it('Codex: reads the older flat records', () => {
    const lines = read([
      { content: [{ text: 'hi', type: 'input_text' }], role: 'user', type: 'message' },
      { arguments: '{}', call_id: 'x', name: 'shell', type: 'function_call' },
      { call_id: 'x', output: 'ok', type: 'function_call_output' },
    ]);
    expect(conversation(lines)).toEqual(['user: hi']);
    expect(lines[2]).toMatchObject({ results: [{ content: 'ok', toolName: 'shell' }] });
  });

  it('Pi and omp: message envelope, tool calls and results, usage', () => {
    const lines = read([
      { cwd: '/repo', id: 's', timestamp: AT, type: 'session' },
      {
        message: { content: [{ text: 'hello', type: 'text' }], role: 'user' },
        timestamp: AT,
        type: 'message',
      },
      {
        message: {
          content: [
            { text: 'reading', type: 'text' },
            { arguments: { path: 'a' }, id: 'call-1', name: 'read', type: 'toolCall' },
          ],
          model: 'm',
          role: 'assistant',
          usage: { cacheRead: 2, cacheWrite: 3, input: 10, output: 5 },
        },
        timestamp: AT,
        type: 'message',
      },
      {
        message: {
          content: [{ text: 'ok', type: 'text' }],
          isError: true,
          role: 'toolResult',
          toolCallId: 'call-1',
        },
        timestamp: AT,
        type: 'message',
      },
    ]);
    expect(conversation(lines)).toEqual(['user: hello', 'assistant: reading']);
    expect(lines[3]).toMatchObject({ results: [{ isError: true, toolName: 'read' }] });
    expect(computeStats(lines)).toMatchObject({ outputTokens: 5, toolCalls: 1, userTurns: 1 });
  });

  it('omp: reads the header behind the fixed-width title slot', () => {
    const [line] = createTranscriptParser().line(`my title      {"type":"session","id":"s"}`);
    expect(line).toMatchObject({ lineType: 'session' });
  });

  it('opencode: joins parts to their message, with and without a message id', () => {
    const created = Date.parse(AT);
    const lines = read([
      { id: 'm1', role: 'user', sessionID: 's', time: { created } },
      { id: 'p1', messageID: 'm1', text: 'do it', type: 'text' },
      { modelID: 'big', role: 'assistant', time: { created }, tokens: { input: 4, output: 6 } },
      { text: 'on it', type: 'text' },
      {
        callID: 'c',
        state: { input: { command: 'ls' }, output: 'a b', status: 'completed' },
        tool: 'bash',
        type: 'tool',
      },
    ]);
    expect(conversation(lines)).toEqual(['user: do it', 'assistant: on it']);
    expect(lines.at(-1)).toMatchObject({ results: [{ content: 'a b', toolName: 'bash' }] });
    expect(computeStats(lines)).toMatchObject({
      firstTimestamp: AT,
      models: ['big'],
      outputTokens: 6,
      toolCalls: 1,
    });
  });

  const gemini = {
    messages: [
      { content: 'explain', id: 'a', timestamp: AT, type: 'user' },
      {
        content: 'sure',
        id: 'b',
        model: 'gemini-pro',
        timestamp: AT,
        tokens: { cached: 1, input: 10, output: 3 },
        toolCalls: [
          {
            args: { p: 1 },
            id: 't',
            name: 'read_file',
            result: [{ functionResponse: { response: { output: 'body' } } }],
            status: 'success',
          },
        ],
        type: 'gemini',
      },
    ],
    sessionId: 's',
  };

  it('Gemini CLI: one JSON document, pretty-printed or on one line', () => {
    for (const text of [JSON.stringify(gemini, null, 2), JSON.stringify(gemini)]) {
      const parser = createTranscriptParser();
      const lines = [...text.split('\n').flatMap((l) => parser.line(l)), ...parser.end()];
      expect(conversation(lines)).toEqual(['user: explain', 'assistant: sure']);
      expect(lines.at(-1)).toMatchObject({ results: [{ content: 'body', toolName: 'read_file' }] });
    }
  });

  it('Gemini CLI: a re-appended message adds only what is new', () => {
    const [user, full] = gemini.messages;
    const lines = read([user, { ...full, toolCalls: [] }, full]);
    expect(conversation(lines)).toEqual(['user: explain', 'assistant: sure']);
    expect(computeStats(lines).toolCalls).toBe(1);
  });

  it('drops an impossible timestamp instead of passing it on', () => {
    expect(
      parse({ message: { content: 'x' }, timestamp: 'not a date', type: 'user' }),
    ).not.toHaveProperty('timestamp');
  });
});

describe('oversize lines', () => {
  it('replaces the line and reads the rest', () => {
    const splitter = createLineSplitter();
    const parser = createTranscriptParser();
    const chunk = 'z'.repeat(1024 * 1024);
    const lines: string[] = splitter.push('"');
    for (let sent = 0; sent <= MAX_LINE_CHARS; sent += chunk.length) {
      lines.push(...splitter.push(chunk));
    }
    lines.push(...splitter.push('"\n{"message":{"content":"after"},"type":"user"}'));
    lines.push(...splitter.end());
    const parsed = lines.flatMap((l) => parser.line(l));
    expect(parsed[0]).toMatchObject({ kind: 'metadata', lineType: 'oversize' });
    expect(conversation(parsed)).toEqual(['user: after']);
  });
});
