import { describe, expect, it } from 'vitest';

import { MAX_SCAN_BYTES, readTranscriptTurnsPage, turnOfLine } from './transcript-turns';

const enc = new TextEncoder();

function stream(chunks: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const chunk of chunks) {
        c.enqueue(enc.encode(chunk));
      }
      c.close();
    },
  });
}

const user = (text: string) => JSON.stringify({ message: { content: text }, type: 'user' });

describe('readTranscriptTurnsPage', () => {
  it('parses lines split across chunks, including a final line with no newline', async () => {
    const body = `${user('one')}\n${user('two')}`;
    const mid = Math.floor(body.length / 2);
    const page = await readTranscriptTurnsPage(stream([body.slice(0, mid), body.slice(mid)]), {
      maxBytes: 65536,
      startIndex: 0,
    });
    expect(page.turns.map((t) => t.text)).toEqual(['one', 'two']);
    expect(page.nextIndex).toBeNull();
  });

  it('numbers turns by parseable line, skipping blank and unparseable ones', async () => {
    const body = ['', user('a'), 'garbage', JSON.stringify({ type: 'summary' }), user('b')].join(
      '\n',
    );
    const page = await readTranscriptTurnsPage(stream([body]), { maxBytes: 65536, startIndex: 0 });
    expect(page.turns.map((t) => t.index)).toEqual([0, 2]);
  });

  it('resumes at startIndex and keeps tool names learned before it', async () => {
    const assistant = JSON.stringify({
      message: { content: [{ id: 'x1', input: {}, name: 'Grep', type: 'tool_use' }] },
      type: 'assistant',
    });
    const result = JSON.stringify({
      message: { content: [{ content: 'hit', tool_use_id: 'x1', type: 'tool_result' }] },
      type: 'user',
    });
    const page = await readTranscriptTurnsPage(stream([[assistant, result].join('\n')]), {
      maxBytes: 65536,
      startIndex: 1,
    });
    expect(page.turns).toHaveLength(1);
    expect(page.turns[0]?.text).toBe('[tool_result Grep] hit');
  });

  it('never returns more than the byte budget and always makes progress', async () => {
    const body = Array.from({ length: 10 }, (_, i) => user(`${i}${'z'.repeat(400)}`)).join('\n');
    let start = 0;
    const seen: number[] = [];
    for (let guard = 0; guard < 20; guard++) {
      const page = await readTranscriptTurnsPage(stream([body]), {
        maxBytes: 1500,
        startIndex: start,
      });
      expect(page.turns.length).toBeGreaterThan(0);
      expect(JSON.stringify(page.turns).length).toBeLessThanOrEqual(1500);
      seen.push(...page.turns.map((t) => t.index));
      if (page.nextIndex === null) {
        break;
      }
      start = page.nextIndex;
    }
    expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('cuts one oversize turn instead of refusing it', async () => {
    const page = await readTranscriptTurnsPage(stream([user('Q'.repeat(50_000))]), {
      maxBytes: 2048,
      startIndex: 0,
    });
    expect(page.truncated).toBe(true);
    expect(page.turns[0]?.text.endsWith('…[truncated]')).toBe(true);
    expect(page.bytes).toBeLessThan(2048);
  });

  it('exposes a scan limit that bounds how much a cursor can make it read', () => {
    expect(MAX_SCAN_BYTES).toBeGreaterThan(1024 * 1024);
  });
});

describe('turnOfLine', () => {
  it('drops metadata and renders an interruption note as a system turn', () => {
    expect(turnOfLine({ kind: 'metadata', lineType: 'summary', src: {} }, 0)).toBeNull();
    expect(
      turnOfLine(
        { kind: 'tool-results', note: '[Request interrupted by user]', results: [], src: {} },
        3,
      ),
    ).toMatchObject({ index: 3, role: 'system' });
  });
});
