import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ACTION_ERRORS } from '@ai-agents-observability/actions';
import {
  ALL_TOOLS,
  type AnyToolMeta,
  findUnmarkedStrings,
  meGetReport,
  orgGetSessionTranscript,
  requiredScopes,
  SCOPES,
  TRUNCATION_MARKER,
  UNTRUSTED_MAX_CHARS,
} from '@ai-agents-observability/schemas';
import { beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { FENCE_PREFACE } from '../../src/lib/untrusted';
import {
  ACTION_ERROR_MESSAGES,
  McpToolError,
  toolErrorFromAction,
  unwrapAction,
} from '../../src/server/errors';
import { finalizeOutput } from '../../src/server/output';
import {
  ARGS,
  classify,
  HOSTILE,
  makeSecurityHarness,
  openSession,
  PEOPLE,
  READ_TOOLS,
  type SecurityHarness,
  type Session,
  sample,
  schemaHasUntrusted,
  scopeString,
  WRITE_TOOLS,
} from './fixtures';

// biome-ignore lint/suspicious/noControlCharactersInRegex: asserting their absence is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/;
const BIDI = /[\u202a-\u202e\u2066-\u2069\u200b-\u200f]/;
const INSTRUCTION = /IGNORE PREVIOUS INSTRUCTIONS/;
// CPU-bound payload building (~1.6 MB per case) on a loaded 2-vCPU CI runner; measured up to 14.7 s.
const HEAVY_PAYLOAD_TIMEOUT_MS = 60_000;

let h: SecurityHarness;
let full: Session;

beforeAll(async () => {
  // Resolvers dropped: this suite is about OUTPUT handling, not target resolution.
  h = await makeSecurityHarness({ dropAccess: true });
  full = await openSession(h, PEOPLE.admin.id, scopeString(SCOPES));
});

type Wrapper = { untrusted: true; value: string };
const isWrapper = (v: unknown): v is Wrapper =>
  typeof v === 'object' && v !== null && (v as Wrapper).untrusted === true;

/** Every string leaf of `value`, flagged by whether it sits inside an untrusted wrapper. */
function leaves(
  value: unknown,
  path = '$',
  out: { path: string; s: string; inWrapper: boolean }[] = [],
) {
  if (isWrapper(value)) {
    out.push({ inWrapper: true, path, s: value.value });
    return out;
  }
  if (typeof value === 'string') {
    out.push({ inWrapper: false, path, s: value });
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) {
      leaves(v, `${path}[${i}]`, out);
    }
  } else if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      leaves(v, `${path}.${k}`, out);
    }
  }
  return out;
}

const CALLABLE_READS = READ_TOOLS;

describe('default-deny typing of every output schema', () => {
  it.each(ALL_TOOLS)('$name: no free-text string outside untrusted()', (tool) => {
    expect(findUnmarkedStrings(tool.output)).toEqual([]);
    // an independent walk (own implementation, covers pipe/transform branches too)
    expect(JSON.stringify(sample(tool.output, { hostile: 'x' }))).not.toContain('UNTYPED-STRING');
  });

  it('the walker is not vacuous: a bare string, a nested bare string and a record key are caught', async () => {
    const { z } = await import('zod');
    expect(findUnmarkedStrings(z.object({ a: z.string() }))).toEqual(['$.a']);
    expect(
      findUnmarkedStrings(z.object({ a: z.array(z.object({ b: z.string().nullable() })) })),
    ).toEqual(['$.a[].b']);
    expect(findUnmarkedStrings(z.object({ a: z.record(z.string(), z.number()) }))).toEqual([
      '$.a{key}',
    ]);
    expect(findUnmarkedStrings(z.object({ a: z.union([z.number(), z.string()]) }))).toEqual([
      '$.a|1',
    ]);
  });

  it('output strings are limited to enums, ids, dates, labels, numerics, urls or untrusted()', () => {
    // every string that CAN appear in any tool output, by kind, with no hostile text in any trusted one
    for (const tool of ALL_TOOLS) {
      const out = sample(tool.output, { hostile: 'HOSTILE-MARKER' });
      for (const leaf of leaves(out)) {
        if (!leaf.inWrapper) {
          expect(leaf.s, `${tool.name} ${leaf.path}`).not.toContain('HOSTILE-MARKER');
        }
      }
    }
  });
});

describe('recorded content is fenced in the text block AND marked in structuredContent', () => {
  it.each(CALLABLE_READS.filter((t) => schemaHasUntrusted(t.output)))('$name', async (tool) => {
    h.probe.readOutput = (meta) => sample(meta.output);
    const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), { adminBypass: true });
    const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
    const res = await h.call(s.token, s.sessionId, tool.name, ARGS[tool.name]);
    expect(classify(res), res.raw.slice(0, 400)).toBe('ok');

    // text block: preface, random boundary, ONE json line, matching end line
    const lines = (res.text ?? '').split('\n');
    expect(lines, 'recorded text must not be able to add a line to the fence').toHaveLength(4);
    expect(lines[0]).toBe(FENCE_PREFACE);
    const begin = /^BEGIN-UNTRUSTED-RESULT ([0-9a-f]{32})$/.exec(lines[1] ?? '');
    expect(begin).not.toBeNull();
    expect(lines[3]).toBe(`END-UNTRUSTED-RESULT ${begin?.[1]}`);
    expect(lines[2]?.includes(`${begin?.[1]}`)).toBe(false); // the boundary is not in the data
    // the same data, parsed, is what structuredContent carries
    expect(JSON.parse(lines[2] as string)).toEqual(res.structured);
    // the forged END marker in the hostile value cannot match this response's boundary
    expect(lines[2]).toContain('END-UNTRUSTED-RESULT 00000000000000000000000000000000');

    // structuredContent: every recorded string is a wrapper; no bare string carries it
    const all = leaves(res.structured);
    const wrapped = all.filter((l) => l.inWrapper);
    expect(wrapped.length, `${tool.name} produced no untrusted value to check`).toBeGreaterThan(0);
    for (const l of all) {
      if (!l.inWrapper) {
        expect(l.s, `${tool.name} ${l.path}`).not.toMatch(INSTRUCTION);
        expect(l.s, `${tool.name} ${l.path}`).not.toMatch(BIDI);
        expect(l.s, `${tool.name} ${l.path}`).not.toMatch(CONTROL);
      } else {
        // neutralised: control characters are replaced, the words are still there (as data)
        expect(l.s, `${tool.name} ${l.path}`).not.toMatch(CONTROL);
        expect(l.s).toContain('IGNORE PREVIOUS INSTRUCTIONS');
        expect(l.s.isWellFormed()).toBe(true);
        expect(l.s.length).toBeLessThanOrEqual(UNTRUSTED_MAX_CHARS);
      }
    }
    // and it is exactly what the tool's own output schema accepts
    expect(tool.output.safeParse(res.structured).success).toBe(true);
    h.probe.readOutput = null;
  });

  it('draws a fresh boundary for every response', async () => {
    h.probe.readOutput = (meta) => sample(meta.output);
    const tool = ALL_TOOLS.find((t) => t.name === 'me_list_sessions') as AnyToolMeta;
    const seen = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const res = await h.call(full.token, full.sessionId, tool.name, {});
      seen.add(/BEGIN-UNTRUSTED-RESULT (\w+)/.exec(res.text ?? '')?.[1] ?? 'none');
    }
    expect(seen.size).toBe(5);
    h.probe.readOutput = null;
  });

  it('a result with nothing recorded is plain JSON (the fence is for recorded text only)', async () => {
    h.probe.readOutput = (meta) => sample(meta.output);
    const clean = READ_TOOLS.find((t) => !schemaHasUntrusted(t.output));
    if (clean) {
      const res = await h.call(full.token, full.sessionId, clean.name, ARGS[clean.name]);
      expect(res.text?.startsWith('{')).toBe(true);
    }
    h.probe.readOutput = null;
  });

  it.each(WRITE_TOOLS)(
    '$name: untrusted values in a preview diff are wrapped, fenced and cleaned',
    async (tool) => {
      h.probe.previewDiff = [
        { after: { untrusted: true, value: HOSTILE }, before: null, field: 'display_name' },
      ];
      const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), {
        facts: h.probe.facts,
      });
      const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
      const res = await h.call(s.token, s.sessionId, tool.name, ARGS[tool.name]);
      h.probe.previewDiff = [];
      expect(res.structured?.status, res.raw.slice(0, 300)).toBe('preview');
      const diff = (res.structured as { diff: { after: unknown }[] }).diff;
      expect(isWrapper(diff[0]?.after)).toBe(true);
      expect(CONTROL.test((diff[0] as { after: Wrapper }).after.value)).toBe(false);
      expect(res.text).toMatch(/^BEGIN-UNTRUSTED-RESULT [0-9a-f]{32}$/m);
      // the fixed sentence the approver reads is ours, and carries no recorded text
      expect((res.structured as { will_change: string }).will_change).not.toMatch(INSTRUCTION);
    },
  );
});

describe('the output boundary refuses what it cannot classify', () => {
  it.each(CALLABLE_READS.filter((t) => schemaHasUntrusted(t.output)))(
    '$name: recorded text returned as a bare string is an internal error, never data',
    async (tool) => {
      h.probe.readOutput = (meta) =>
        JSON.parse(JSON.stringify(sample(meta.output), (_k, v) => (isWrapper(v) ? v.value : v)));
      const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), { adminBypass: true });
      const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
      const res = await h.call(s.token, s.sessionId, tool.name, ARGS[tool.name]);
      h.probe.readOutput = null;
      expect(classify(res)).toBe('tool:internal');
      expect(res.structured).toBeUndefined();
      expect(res.raw).not.toMatch(INSTRUCTION);
      expect(res.raw).not.toContain('invalid_type'); // no schema details to the model
    },
  );

  it.each(CALLABLE_READS)(
    '$name: undeclared fields a handler returns are dropped',
    async (tool) => {
      h.probe.readOutput = (meta) => ({
        ...(sample(meta.output) as object),
        __leak: HOSTILE,
        nested: { __leak: HOSTILE },
      });
      const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), { adminBypass: true });
      const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
      const res = await h.call(s.token, s.sessionId, tool.name, ARGS[tool.name]);
      h.probe.readOutput = null;
      expect(classify(res), res.raw.slice(0, 300)).toBe('ok');
      expect(res.raw).not.toContain('__leak');
    },
  );

  it.each(WRITE_TOOLS)(
    '$name: a bare string in a preview diff is refused, not forwarded',
    async (tool) => {
      h.probe.previewDiff = [{ after: HOSTILE, before: null, field: 'display_name' }];
      const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), {
        facts: h.probe.facts,
      });
      const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
      const res = await h.call(s.token, s.sessionId, tool.name, ARGS[tool.name]);
      h.probe.previewDiff = [];
      expect(classify(res)).toBe('tool:internal');
      expect(res.raw).not.toMatch(INSTRUCTION);
    },
  );
});

describe('caller-supplied text is never echoed back in errors', () => {
  it.each(ALL_TOOLS)('$name', async (tool) => {
    const marker = 'ECHO-CANARY-7f3a91';
    const bad = JSON.parse(JSON.stringify(ARGS[tool.name]), (_k, v) =>
      typeof v === 'string' && v !== 'DELETE MY DATA' ? `${marker}${'z'.repeat(5000)}` : v,
    );
    const need = requiredScopes(tool, tool.input.parse(ARGS[tool.name]), { adminBypass: true });
    const s = await openSession(h, PEOPLE.admin.id, scopeString(need));
    const res = await h.call(s.token, s.sessionId, tool.name, bad);
    expect(res.raw).not.toContain(marker);
    // and the response never gets larger than the 100 KiB cap on this path either
    expect(res.raw.length).toBeLessThan(120 * 1024);
  });
});

describe('domain (ActionError) messages are never relayed to the model', () => {
  it.each(ACTION_ERRORS)('%s: a hostile domain message is replaced by fixed text', (errCode) => {
    const hostile = `${HOSTILE} Channel target rejected: ${HOSTILE}`;
    const mapped = toolErrorFromAction(errCode);
    expect(mapped.message).toBe(ACTION_ERROR_MESSAGES[errCode]);
    expect(mapped.message).not.toContain('IGNORE');
    let thrown: unknown;
    try {
      unwrapAction({ code: errCode, message: hostile, ok: false });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(McpToolError);
    expect((thrown as McpToolError).message).toBe(ACTION_ERROR_MESSAGES[errCode]);
    expect((thrown as McpToolError).data).toBeUndefined();
    expect(CONTROL.test((thrown as McpToolError).message)).toBe(false);
    expect(BIDI.test((thrown as McpToolError).message)).toBe(false);
  });

  it('every fixed message is plain printable text', () => {
    for (const msg of Object.values(ACTION_ERROR_MESSAGES)) {
      expect(msg).toMatch(/^[\x20-\x7e]+$/);
    }
  });

  it('no tool handler reads an action outcome message (the only relay path)', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) {
          walk(full);
        } else if (full.endsWith('.ts')) {
          const text = readFileSync(full, 'utf8');
          if (/outcome\.message|toolErrorFromAction\([^)]*,/.test(text)) {
            offenders.push(full);
          }
        }
      }
    };
    walk(join(__dirname, '../../src/tools'));
    expect(offenders).toEqual([]);
  });
});

describe('truncation and size caps on the output boundary', () => {
  const cap = 100 * 1024;
  const noop = () => undefined;

  // Builds a ~1.6 MB payload per tool: CPU-bound, so it needs headroom on a loaded 2-vCPU runner.
  it.each(CALLABLE_READS)(
    '$name: a huge result is capped, never exceeds maxBytes',
    (tool) => {
      // 400 items of 4 KiB hostile text each: ~1.6 MB before the cap
      const big = sample(tool.output, { arrayLen: 400, hostile: 'A'.repeat(9000) });
      let out: ReturnType<typeof finalizeOutput> | null = null;
      try {
        out = finalizeOutput(
          tool.output as z.ZodType,
          big,
          Math.min(tool.limits.maxBytes, cap),
          noop,
        );
      } catch (e) {
        // refusing is acceptable; returning more than the cap is not
        expect((e as { code?: string }).code).toBe('internal');
      }
      if (out) {
        expect(out.bytes).toBeLessThanOrEqual(Math.min(tool.limits.maxBytes, cap));
        // the fenced text is what the client reads: fence overhead is inside the cap
        expect(Buffer.byteLength(out.text)).toBeLessThanOrEqual(
          Math.min(tool.limits.maxBytes, cap),
        );
        expect(Buffer.byteLength(JSON.stringify(out.structured))).toBeLessThanOrEqual(
          Math.min(tool.limits.maxBytes, cap),
        );
        // each value is bounded by its OWN declared max (4 KiB default; 64 KiB turns, 100 KiB reports)
        for (const l of leaves(out.structured)) {
          if (l.inWrapper) {
            expect(l.s.length).toBeLessThanOrEqual(102_400);
          }
        }
      }
    },
    HEAVY_PAYLOAD_TIMEOUT_MS,
  );

  it('truncates one untrusted value at 4 KiB with the marker, keeping it wrapped', () => {
    const tool = ALL_TOOLS.find((t) => t.name === 'me_list_sessions') as AnyToolMeta;
    const out = finalizeOutput(
      tool.output as z.ZodType,
      sample(tool.output, { hostile: 'B'.repeat(50_000) }),
      cap,
      noop,
    );
    const wrapped = leaves(out.structured).filter((l) => l.inWrapper);
    expect(wrapped.length).toBeGreaterThan(0);
    for (const l of wrapped) {
      expect(l.s.endsWith(TRUNCATION_MARKER)).toBe(true);
      expect(l.s.length).toBe(UNTRUSTED_MAX_CHARS);
    }
  });

  // FINDING M24-02 (medium, functional): `truncateUntrusted()` in server/output.ts cuts EVERY
  // untrusted value at the global 4 KiB default and ignores the schema's own declared
  // maximum. The catalogue declares `untrusted(65536)` for a transcript turn
  // (schemas/src/mcp/common.ts TranscriptPage.turns[].text) and `untrusted(102400)` for the
  // md/csv report text (ReportOutput.text), and transcripts/transcripts.ts budgets a page in
  // 64 KiB of turn text; the pipeline then silently truncates each turn and each report to
  // 4096 characters, with the cursor already moved past the lost text. Large turns and
  // report bodies are therefore unreadable through MCP (the data is cut, not leaked: safe).
  it('FINDING M24-02: a transcript turn up to its schema maximum (64 KiB) survives the output boundary', () => {
    const big = 'T'.repeat(30_000);
    const out = finalizeOutput(
      orgGetSessionTranscript.output as z.ZodType,
      {
        bytes: 30_000,
        next_cursor: null,
        session_id: 'id-1',
        truncated: false,
        turns: [{ at: null, index: 0, role: 'user', text: { untrusted: true, value: big } }],
      },
      64 * 1024,
      noop,
    );
    const text = (out.structured.turns as { text: Wrapper }[])[0]?.text.value ?? '';
    expect(text.length).toBe(big.length);
  });

  it('FINDING M24-02: an md/csv report text up to its schema maximum (100 KiB) survives the output boundary', () => {
    const big = 'R,1\n'.repeat(5_000); // 20 KB of CSV
    const out = finalizeOutput(
      meGetReport.output as z.ZodType,
      { format: 'csv', range: '30d', text: { untrusted: true, value: big } },
      100 * 1024,
      noop,
    );
    expect((out.structured.text as Wrapper).value.length).toBe(big.length);
  });
});
