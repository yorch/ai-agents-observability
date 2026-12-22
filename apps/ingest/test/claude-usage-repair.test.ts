import { join } from 'node:path';

import { redact } from '@ai-agents-observability/redaction';
import type { PriceTable } from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';

import {
  groupMessages,
  planSessionRepair,
  type StoredEvent,
  stopEventId,
} from '../src/lib/claude-usage-repair';

const TABLE: PriceTable = {
  generated_at: '2026-01-01T00:00:00Z',
  prices: {
    m: {
      cache_read_per_mtok: 0,
      cache_write_per_mtok: 0,
      input_per_mtok: 1,
      output_per_mtok: 0,
    },
  },
  version: 't',
};

const uuid = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
const at = (n: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, n));

function line(n: number, messageId: string | null, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    message: {
      content: [],
      id: messageId ?? undefined,
      model: 'm',
      role: 'assistant',
      usage: { input_tokens: 100 },
      ...extra,
    },
    timestamp: at(n).toISOString(),
    type: 'assistant',
    uuid: uuid(n),
  });
}

function stop(n: number, extra: Partial<StoredEvent> = {}): StoredEvent {
  return {
    agent_type: 'CLAUDE_CODE',
    attributed_cost_usd: null,
    cache_creation_tokens: 0,
    cache_read_tokens: 0,
    cost_usd: '0.000100',
    downstream_cost_usd: null,
    event_id: stopEventId(uuid(n)),
    event_type: 'Stop',
    input_tokens: 100,
    metadata: { source: 'claude-jsonl' },
    model: 'm',
    output_tokens: 0,
    parent_event_id: null,
    tool_output_bytes: null,
    ts: at(n),
    turn_number: n,
    ...extra,
  };
}

const plan = (lines: string[], rows: StoredEvent[], held?: Set<string>) =>
  planSessionRepair(groupMessages(lines), rows, TABLE, held);

describe('stopEventId', () => {
  it('is the id the hook gives the same transcript line', async () => {
    // A variable path: the hook is outside this app's TypeScript project on purpose.
    const path = join(__dirname, '../../hook/src/lib/claude-turns.ts');
    const hook = await import(path);
    const ts = at(1).toISOString();
    expect(stopEventId(uuid(1))).toBe(hook.stopEventId({ type: 'assistant', uuid: uuid(1) }, ts));
    expect(stopEventId(ts)).toBe(hook.stopEventId({ type: 'assistant' }, ts));
  });
});

describe('groupMessages', () => {
  it('groups lines by message, keeps file order, and gives a line without an id its own turn', () => {
    const groups = groupMessages([
      line(1, 'msg_a'),
      '{"type":"user","uuid":"x"}',
      line(2, 'msg_b'),
      line(3, 'msg_a'),
      line(4, null),
    ]);
    expect(groups.map((g) => g.map((l) => l.ts))).toEqual([
      [at(1).getTime(), at(3).getTime()],
      [at(2).getTime()],
      [at(4).getTime()],
    ]);
  });

  it('finds the same ids in a redacted transcript', () => {
    const raw = line(1, 'msg_011CiG9HkPQz8coEbUW3Anzb', {
      content: [
        { text: 'API_TOKEN=abcdefgh12345678 and dev@example.com', type: 'text' },
        { id: 'toolu_01AbCdEfGhIjKlMnOpQrStUv', input: {}, name: 'Bash', type: 'tool_use' },
      ],
    });
    const { flags, text } = redact(raw);
    expect(flags).not.toEqual([]);
    expect(groupMessages([text])).toEqual(groupMessages([raw]));
  });

  it('reads the ids of a line that older redaction broke', () => {
    const good = groupMessages([line(1, 'msg_a')]);
    const broken = line(1, 'msg_a').replace('"content":[]', '"content":[{"text":"x]');
    expect(() => JSON.parse(broken)).toThrow();
    const [salvaged] = groupMessages([broken, line(2, 'msg_a')]);
    expect(salvaged?.[0]).toMatchObject({ eventId: good[0]?.[0]?.eventId, ts: at(1).getTime() });
    expect(salvaged).toHaveLength(2);
  });
});

describe('planSessionRepair', () => {
  it('takes the largest count per field when the lines of a message differ', () => {
    const result = plan(
      [line(1, 'msg_a'), line(2, 'msg_a', { usage: { input_tokens: 250 } })],
      [stop(1), stop(2, { input_tokens: 250 })],
    );
    expect(result.updates).toMatchObject([{ cost_usd: '0.000250', input_tokens: 250 }]);
    expect(result.after.input_tokens).toBe(250);
  });

  it('keeps the stored cost when the tokens do not move', () => {
    const rows = [stop(1, { cost_usd: '9.000000' }), stop(2, { cost_usd: '9.000000' })];
    expect(plan([line(1, 'msg_a'), line(2, 'msg_a')], rows).after.costUsd).toBe(9);
  });

  it('does not renumber when a turn in the middle is not in the transcript', () => {
    const rows = [stop(1), stop(2), stop(3), stop(4)];
    const result = plan([line(1, 'msg_a'), line(2, 'msg_a'), line(4, 'msg_c')], rows);
    expect(result).toMatchObject({ deletes: [{ ts: at(2) }], unmatched: 1, updates: [] });
  });

  it('leaves a message under its own id when another session holds the first one', () => {
    const lines = [line(1, 'msg_a'), line(2, 'msg_a'), line(3, 'msg_a')];
    const rows = [stop(2), stop(3)];
    const held = new Set([`${stopEventId(uuid(1))}|${at(1).getTime()}`]);
    const result = plan(lines, rows, held);
    expect(result.copies).toEqual([]);
    expect(result.deletes).toEqual([{ eventId: stopEventId(uuid(3)), ts: at(3) }]);
  });

  it('never counts or changes a subagent turn or a plain Stop', () => {
    const rows = [
      stop(1),
      stop(2, { metadata: { agent_id: 'x', source: 'claude-jsonl' }, turn_number: null }),
      stop(3, { input_tokens: null, metadata: {}, turn_number: null }),
    ];
    const result = plan([line(1, 'msg_a'), line(2, 'msg_a'), line(3, 'msg_a')], [...rows]);
    // The plain Stop of line 3 does match an id here, so it is the only surplus row.
    expect(result.deletes).toEqual([{ eventId: stopEventId(uuid(3)), ts: at(3) }]);
    expect(plan([line(1, 'msg_a')], rows)).toMatchObject({
      deletes: [],
      unmatched: 0,
      updates: [],
    });
  });
});
