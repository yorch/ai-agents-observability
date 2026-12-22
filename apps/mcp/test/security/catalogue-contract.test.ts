import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import {
  ALL_TOOLS,
  CAPABILITY_MANIFEST,
  isStepUpScope,
  MCP_AUDIT_ACTIONS,
  requiredScopes,
  resolveTier,
  SCOPES,
  TOOL_BY_NAME,
} from '@ai-agents-observability/schemas';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { describeTool } from '../../src/server/mcp-server';
import { TOOL_GROUPS } from '../../src/tools/groups';
import { registerAllTools, ToolRegistry } from '../../src/tools/registry';
import { ARGS, NON_SECURITY_FACTS, SECURITY_FACTS } from './fixtures';

const SRC = join(__dirname, '../../src');
const names = ALL_TOOLS.map((t) => t.name);

function walk(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) {
      walk(p, out);
    } else if (p.endsWith('.ts')) {
      out.push(p);
    }
  }
  return out;
}

// ── 1. catalogue <-> registry ────────────────────────────────────────────────

describe('every catalogued tool is registered, and nothing else is', () => {
  it('registerAllTools() registers exactly the ALL_TOOLS catalogue, by identity', async () => {
    const registry = new ToolRegistry(); // strict: refuses a meta that is not the catalogue entry
    await registerAllTools(registry);
    const registered = registry.list().map((t) => t.meta.name);

    expect(new Set(registered).size).toBe(registered.length);
    expect([...registered].sort()).toEqual([...names].sort());
    for (const tool of registry.list()) {
      expect(tool.meta).toBe(TOOL_BY_NAME.get(tool.meta.name));
    }
  });

  it('every tool group is listed in groups.ts (a new group file cannot be forgotten)', () => {
    const groupDirs = readdirSync(join(SRC, 'tools')).filter((f) =>
      statSync(join(SRC, 'tools', f)).isDirectory(),
    );
    const grouped = readFileSync(join(SRC, 'tools/groups.ts'), 'utf8');
    for (const dir of groupDirs) {
      expect(grouped, `tools/${dir} is not loaded by TOOL_GROUPS`).toContain(`'./${dir}`);
    }
    expect(TOOL_GROUPS.length).toBeGreaterThanOrEqual(groupDirs.length);
  });

  it('has one explicit sample-argument row per catalogued tool, and each row parses', () => {
    expect(Object.keys(ARGS).sort()).toEqual([...names].sort());
    for (const tool of ALL_TOOLS) {
      const parsed = tool.input.safeParse(ARGS[tool.name]);
      expect(parsed.success, `${tool.name}: sample args must satisfy the input schema`).toBe(true);
    }
  });
});

// ── 2. catalogue lints (rules that must hold for every tool) ─────────────────

describe('catalogue consistency', () => {
  it('uses <area>_<verb>_<noun> names in the five documented areas', () => {
    for (const n of names) {
      expect(n).toMatch(/^(me|team|org|grants|admin)_[a-z]+(_[a-z0-9]+)*$/);
    }
    expect(new Set(names).size).toBe(names.length);
  });

  it('only names scopes that exist', () => {
    for (const t of ALL_TOOLS) {
      for (const s of [...t.scopes, ...(t.adminBypassScopes ?? [])]) {
        expect(SCOPES).toContain(s);
      }
    }
  });

  it('a tier-2 tool requires a step-up scope; a tier-1 tool with no tierFor requires none', () => {
    for (const t of ALL_TOOLS) {
      const staticStepUp = t.scopes.some(isStepUpScope);
      if (t.tier === 2) {
        expect(staticStepUp, `${t.name} is tier 2 but needs no step-up scope`).toBe(true);
      } else if (!t.tierFor && !t.scopesFor) {
        expect(staticStepUp, `${t.name} is tier 1 but requires a step-up scope`).toBe(false);
      }
    }
  });

  it('dynamic tiers fail closed: absent facts and security facts are tier 2 with a step-up scope', () => {
    const dynamic = ALL_TOOLS.filter((t) => t.tierFor || t.scopesFor);
    expect(dynamic.length).toBeGreaterThan(0);
    for (const t of dynamic) {
      const args = t.input.parse(ARGS[t.name]);
      for (const facts of [SECURITY_FACTS, undefined]) {
        // admin_trigger_job / update_job_config / set_alert_channel_enabled depend on the
        // ARGUMENTS, not facts; their risky arguments are exercised below.
        const dependsOnFacts = t.name.includes('alert_rule') || t.name.includes('budget');
        if (!dependsOnFacts) {
          continue;
        }
        expect(resolveTier(t, args, facts), `${t.name} facts=${JSON.stringify(facts)}`).toBe(2);
        expect(requiredScopes(t, args, facts ? { facts } : {}).some(isStepUpScope), t.name).toBe(
          true,
        );
      }
      expect(resolveTier(t, args, NON_SECURITY_FACTS) <= 2).toBe(true);
    }
  });

  it('argument-dependent tools demand a step-up scope for their risky arguments', () => {
    const C1 = '00000000-0000-4000-8000-000000000001';
    const risky: [string, Record<string, unknown>][] = [
      ['admin_trigger_job', { confirm: false, job: 'judge-sessions' }],
      ['admin_trigger_job', { confirm: false, job: 'sweep-retention' }],
      ['admin_update_job_config', { confirm: false, enabled: true, job: 'judge-sessions' }],
      ['admin_trigger_job', { confirm: false, job: 'evaluate-alerts' }],
      ['admin_update_job_config', { confirm: false, enabled: false, job: 'evaluate-alerts' }],
      ['admin_set_alert_channel_enabled', { channel_id: C1, confirm: false, enabled: true }],
      ['admin_set_alert_channel_enabled', { channel_id: C1, confirm: false, enabled: false }],
    ];
    for (const [name, args] of risky) {
      const t = TOOL_BY_NAME.get(name);
      expect(t, name).toBeDefined();
      if (!t) {
        continue;
      }
      const input = t.input.parse(args);
      expect(requiredScopes(t, input).some(isStepUpScope), `${name} ${JSON.stringify(args)}`).toBe(
        true,
      );
      expect(resolveTier(t, input)).toBe(2);
    }
    // and the safe arguments stay tier 1, so tier 2 is not simply "always on"
    for (const [name, args] of [
      ['admin_trigger_job', { confirm: false, job: 'index-transcripts' }],
    ] as const) {
      const t = TOOL_BY_NAME.get(name);
      if (t) {
        expect(resolveTier(t, t.input.parse(args))).toBe(1);
      }
    }
  });

  it('annotations agree with kind: reads are read-only and idempotent, writes are not read-only', () => {
    for (const t of ALL_TOOLS) {
      expect(t.annotations.openWorldHint, t.name).toBe(false);
      if (t.kind === 'read') {
        expect(t.annotations.readOnlyHint, t.name).toBe(true);
        expect(t.annotations.destructiveHint, t.name).toBe(false);
      } else {
        expect(t.annotations.readOnlyHint, t.name).toBe(false);
      }
    }
  });

  it('destructive writes are tier 2 (delete, revoke, retention, account deletion)', () => {
    for (const t of ALL_TOOLS.filter((x) => x.annotations.destructiveHint)) {
      if (t.name === 'me_unlink_session_pull_request') {
        continue; // reversible own-data link (tier 1 by design 4.2)
      }
      expect(t.tier, `${t.name} is destructive but tier 1`).toBe(2);
    }
  });

  it('every write takes a required boolean `confirm` (no default) and an optional confirm_token', () => {
    for (const t of ALL_TOOLS.filter((x) => x.kind === 'write')) {
      const js = z.toJSONSchema(t.input, {
        io: 'input',
        target: 'draft-7',
        unrepresentable: 'any',
      });
      const branches = (js as { oneOf?: unknown[] }).oneOf ?? [js];
      for (const b of branches as {
        properties: Record<string, { default?: unknown }>;
        required: string[];
      }[]) {
        expect(b.properties.confirm, t.name).toBeDefined();
        expect(
          b.properties.confirm?.default,
          `${t.name}: confirm must not default`,
        ).toBeUndefined();
        expect(b.required, t.name).toContain('confirm');
        expect(b.required, t.name).not.toContain('confirm_token');
        expect(b.properties.confirm_token, t.name).toBeDefined();
      }
      expect(t.limits.rate, t.name).toBe('write');
      expect(t.input.safeParse({ ...ARGS[t.name], confirm: undefined }).success, t.name).toBe(
        false,
      );
    }
  });

  it('audit metadata is coherent: A-tools and in-tx writes name a real AuditAction', () => {
    for (const t of ALL_TOOLS) {
      if (t.audit !== 'none') {
        expect(MCP_AUDIT_ACTIONS, t.name).toContain(t.auditAction);
      }
      if (t.kind === 'write' && t.auditAction === null) {
        expect(t.auditDeferred, `${t.name}: unaudited write must say why`).toBeTruthy();
      }
      if (t.audit === 'before_read') {
        expect(t.kind, t.name).toBe('read');
      }
      if (t.audit === 'in_tx') {
        expect(t.kind, t.name).toBe('write');
      }
    }
  });

  it('transcript reads and every tier-2 read of ANOTHER user are audited before any data leaves', () => {
    for (const t of ALL_TOOLS.filter((x) => x.kind === 'read' && !x.name.startsWith('me_'))) {
      if (t.limits.rate === 'transcript' || t.tier === 2) {
        expect(t.audit, `${t.name} is sensitive but not audited fail-closed`).toBe('before_read');
      }
      if (t.limits.rate === 'transcript') {
        expect(t.limits.maxBytes, t.name).toBeLessThanOrEqual(64 * 1024);
      }
    }
  });

  it('target-dependent access rules are never a bare role check in the registry', async () => {
    const registry = new ToolRegistry();
    await registerAllTools(registry);
    for (const tool of registry.list()) {
      if (['lead', 'lead_strict', 'org_session'].includes(tool.meta.access)) {
        // team_list and the roster-less aggregates still need a resolver: it is the only
        // place the live team role / grant is consulted.
        expect(tool.options.resolveAccess, `${tool.meta.name} has no resolveAccess`).toBeTypeOf(
          'function',
        );
      }
    }
  });
});

// ── 3. things that must not exist ────────────────────────────────────────────

describe('absent by design', () => {
  it('has no hook-token minting, email change, approve-all or credential-issuing tool', () => {
    const forbidden =
      /(mint|create_cli|issue_|hook_token|update_email|set_email|change_email|approve_all|password|secret)/;
    for (const n of names) {
      expect(n, `${n} must not exist`).not.toMatch(forbidden);
    }
    const profile = TOOL_BY_NAME.get('me_update_profile') as NonNullable<
      ReturnType<typeof TOOL_BY_NAME.get>
    >;
    expect(Object.keys((profile.input as unknown as z.ZodObject).shape).sort()).toEqual([
      'confirm',
      'confirm_token',
      'display_name',
    ]);
  });

  it('approve_grants takes explicit ids only (no "all" switch, bounded batch)', () => {
    const t = TOOL_BY_NAME.get('admin_approve_grants');
    const js = z.toJSONSchema((t as NonNullable<typeof t>).input, {
      io: 'input',
      target: 'draft-7',
      unrepresentable: 'any',
    }) as { properties: Record<string, { maxItems?: number; minItems?: number }> };
    expect(Object.keys(js.properties).sort()).toEqual([
      'confirm',
      'confirm_token',
      'grant_ids',
      'hours',
    ]);
    expect(js.properties.grant_ids?.minItems).toBe(1);
    expect(js.properties.grant_ids?.maxItems).toBeLessThanOrEqual(20);
  });

  it('the capability manifest excludes minting, email change and approve-all, with reasons', () => {
    const reasons = Object.entries(CAPABILITY_MANIFEST).filter(([, e]) => 'excluded' in e);
    const byId = new Map(reasons.map(([id, e]) => [id, (e as { excluded: string }).excluded]));
    expect(byId.get('virtual:hook-token-mint')).toMatch(/minting/i);
    expect(byId.get('virtual:me-email-change')).toBeTruthy();
    expect(byId.get('action:admin/access-grants/actions.ts#approveAllPending')).toMatch(
      /no approve-all/i,
    );
    expect(byId.get('route:api/auth/token/route.ts#POST')).toBeTruthy();
    // no capability may map to a tool that is not catalogued
    for (const e of Object.values(CAPABILITY_MANIFEST)) {
      if ('tools' in e) {
        for (const tool of e.tools) {
          expect(TOOL_BY_NAME.has(tool), tool).toBe(true);
        }
      }
    }
  });

  it('apps/mcp source: no process.env outside config.ts, and no inbound Authorization forwarded', () => {
    for (const file of walk(SRC)) {
      const text = readFileSync(file, 'utf8');
      const code = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      if (!file.endsWith('/src/config.ts')) {
        expect(code, `${file} reads process.env`).not.toMatch(/process\.env/);
      }
      // An outbound call must not be built from the inbound request's headers.
      if (/\bfetch\(/.test(code.replace(/Bun\.serve[\s\S]*?\)/, ''))) {
        expect(code, `${file} calls fetch and touches request headers`).not.toMatch(
          /headers\.get\(['"]authorization|req\.header\(['"]authorization/i,
        );
      }
    }
  });

  it('apps/mcp source: no sampling, no elicitation requests, no web/hook credential issuing', () => {
    for (const file of walk(SRC)) {
      const code = readFileSync(file, 'utf8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      // The server never asks the client anything: elicitation is not a control (DESIGN 4.3).
      expect(code, file).not.toMatch(/createMessage|elicitInput|ElicitRequest|sendLoggingMessage/);
      // Credentials of other systems are not minted or accepted here.
      expect(code, file).not.toMatch(
        /issueHookToken|issueAccessToken|issueWebSession|rotateRefreshToken|verifyOpaqueToken|hashPassword|verifyPassword/,
      );
      // Approval is the web's job; no code in mcp may perform it.
      expect(code, file).not.toMatch(/approveConfirmation|approveAuthorizationRequest/);
    }
  });

  it('no tool input can carry a URL to fetch (only the tier-2 alert-channel target may be a destination)', () => {
    for (const t of ALL_TOOLS) {
      const js = z.toJSONSchema(t.input, {
        io: 'input',
        target: 'draft-7',
        unrepresentable: 'any',
      });
      const props = new Set<string>();
      const collect = (node: unknown): void => {
        if (Array.isArray(node)) {
          node.forEach(collect);
        } else if (node && typeof node === 'object') {
          for (const [k, v] of Object.entries(node)) {
            if (k === 'properties' && v && typeof v === 'object') {
              for (const p of Object.keys(v)) {
                props.add(p);
              }
            }
            if (k === 'format' && ['uri', 'url', 'hostname', 'ipv4', 'ipv6'].includes(String(v))) {
              props.add(`format:${String(v)}`);
            }
            collect(v);
          }
        }
      };
      collect(js);
      for (const p of props) {
        if (
          /(^|_)(url|uri|href|endpoint|webhook|host|hostname)($|_)/i.test(p) ||
          p.startsWith('format:')
        ) {
          expect.soft(`${t.name}.${p}`).toBe('never');
        }
      }
    }
    const channel = TOOL_BY_NAME.get('admin_add_alert_channel');
    expect(channel?.tier).toBe(2);
    expect((channel?.input as unknown as z.ZodObject | undefined)?.shape.type).toBeDefined();
  });

  // FINDING M24-01 (low): the design (docs/mcp/DESIGN.md section 6, "Contract tests") says
  // apps/mcp source has no `createClient(`, and index.ts promises "apps/mcp never builds a
  // client of its own". oauth/deps.ts `buildDefaultDeps()` (the fallback used when
  // configureOAuth() was not called) builds its own unguarded client and logger (with a
  // narrower redact list than lib/logger.ts). Dead in production (index.ts always calls
  // configureOAuth) but it violates the documented contract.
  it('FINDING M24-01: apps/mcp source never calls createClient( or new PrismaClient', () => {
    const offenders = walk(SRC).filter((f) =>
      /\bcreateClient\(|new PrismaClient\b/.test(
        readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

// ── 4. snapshots (a change to the surface shows up in the diff) ──────────────

function row(t: (typeof ALL_TOOLS)[number]): string {
  const args = t.input.parse(ARGS[t.name]);
  const dyn =
    t.scopesFor || t.tierFor
      ? ` | dynamic: nonsecurity=[${requiredScopes(t, args, { facts: NON_SECURITY_FACTS }).join(' ')}]/t${resolveTier(t, args, NON_SECURITY_FACTS)} security=[${requiredScopes(t, args, { facts: SECURITY_FACTS }).join(' ')}]/t${resolveTier(t, args, SECURITY_FACTS)}`
      : '';
  const hints = [
    t.annotations.readOnlyHint ? 'readOnlyHint' : '',
    t.annotations.destructiveHint ? 'destructiveHint' : '',
    t.annotations.idempotentHint ? 'idempotentHint' : '',
    t.annotations.openWorldHint ? 'openWorldHint' : '',
  ]
    .filter(Boolean)
    .join(',');
  return [
    t.name,
    t.kind,
    `tier=${t.tier}`,
    `access=${t.access}`,
    `scopes=[${t.scopes.join(' ')}]`,
    `bypass=[${(t.adminBypassScopes ?? []).join(' ')}]`,
    `audit=${t.audit}:${t.auditAction ?? '-'}${t.auditDeferred ? ' (deferred)' : ''}`,
    `rate=${t.limits.rate}/${t.limits.maxBytes}`,
    `hints=${hints}${dyn}`,
  ].join(' | ');
}

describe('contract snapshots', () => {
  it('tool surface: name, kind, tier, access, scopes, audit, limits, annotations', async () => {
    await expect(`${ALL_TOOLS.map(row).join('\n')}\n`).toMatchFileSnapshot(
      './__snapshots__/tool-surface.txt',
    );
  });

  it('capability manifest: every web capability maps to tools or an explicit exclusion', async () => {
    const lines = Object.entries(CAPABILITY_MANIFEST)
      .map(([id, e]) =>
        `tools` in e
          ? `${id} -> ${[...e.tools].sort().join(', ')}`
          : `${id} -> EXCLUDED: ${e.excluded}`,
      )
      .sort();
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot(
      './__snapshots__/capability-manifest.txt',
    );
  });

  it('scope table: tier and description per scope', async () => {
    const lines = SCOPES.map((s) => `${s} tier=${isStepUpScope(s) ? 2 : 1}`);
    await expect(`${lines.join('\n')}\n`).toMatchFileSnapshot('./__snapshots__/scopes.txt');
  });
});

// ── published input schemas ──────────────────────────────────────────────────

describe('published input schemas are ones the major model APIs accept', () => {
  // A client passes these to its model API unchanged, and one refused tool fails the whole
  // request. Anthropic's API refuses oneOf, allOf and anyOf at the root; OpenAI's refuses those
  // plus enum and not, and wants an object. Below the root, only `anyOf` with null is portable.
  const ROOT_KEYS = new Set([
    '$schema',
    'additionalProperties',
    'description',
    'properties',
    'required',
    'type',
  ]);
  const REFUSED = [
    '$defs',
    '$dynamicRef',
    '$ref',
    'allOf',
    'definitions',
    'dependentRequired',
    'dependentSchemas',
    'else',
    'if',
    'not',
    'oneOf',
    'patternProperties',
    'prefixItems',
    'propertyNames',
    'then',
    'unevaluatedProperties',
  ];
  type Json = Record<string, unknown>;
  const isObject = (v: unknown): v is Json =>
    typeof v === 'object' && v !== null && !Array.isArray(v);

  /** Problems of one property's schema, depth first. */
  function problems(schema: unknown, path: string): string[] {
    if (!isObject(schema)) {
      return [];
    }
    const out = REFUSED.filter((k) => k in schema).map((k) => `${path}: ${k}`);
    if (Array.isArray(schema.type)) {
      out.push(`${path}: a list of types`);
    }
    if (Array.isArray(schema.anyOf)) {
      const options = schema.anyOf as Json[];
      if (options.length !== 2 || options.filter((o) => o.type === 'null').length !== 1) {
        out.push(`${path}: anyOf that is not "or null"`);
      }
      if ('type' in schema || 'properties' in schema) {
        out.push(`${path}: anyOf beside type or properties`);
      }
      out.push(...options.flatMap((o, i) => problems(o, `${path}.anyOf[${i}]`)));
    } else if (!('type' in schema)) {
      out.push(`${path}: no type`);
    }
    for (const [name, child] of Object.entries((schema.properties as Json | undefined) ?? {})) {
      if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(name)) {
        out.push(`${path}.${name}: property name`);
      }
      out.push(...problems(child, `${path}.${name}`));
    }
    out.push(...problems(schema.items, `${path}[]`));
    out.push(...problems(schema.additionalProperties, `${path}{}`));
    return out;
  }

  it.each(names)('%s', async (name) => {
    const registry = new ToolRegistry();
    await registerAllTools(registry);
    const tool = registry.list().find((t) => t.meta.name === name);
    const published = describeTool(tool as NonNullable<typeof tool>);
    const schema = published.inputSchema as Json;

    expect(name).toMatch(/^[a-zA-Z0-9_-]{1,64}$/);
    expect(schema.type).toBe('object');
    expect(isObject(schema.properties)).toBe(true);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema).filter((k) => !ROOT_KEYS.has(k))).toEqual([]);
    expect(problems(schema, name)).toEqual([]);
    for (const [field, value] of Object.entries(schema.properties as Json)) {
      expect((value as Json).description, `${name}.${field} has no description`).toBeTruthy();
    }
  });
});
