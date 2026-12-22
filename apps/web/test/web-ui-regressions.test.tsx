import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/link', () => ({
  default: ({ children, href, ...rest }: { children?: unknown; href: string }) =>
    createElement('a', { href, ...rest }, children as never),
}));

import { ContributingSessions } from '../src/components/me/ContributingSessions';
import { SessionsTable } from '../src/components/me/SessionsTable';
import { SessionVisuals } from '../src/components/me/SessionVisuals';
import { ShareForm, shareNote } from '../src/components/me/ShareSessionButton';
import { Timeline } from '../src/components/me/Timeline';
import { TeamSessionsTable } from '../src/components/team/TeamSessionsTable';
import { ScopedTrendCharts } from '../src/components/team-org/ScopedTrendCharts';
import { submitKeepingFields } from '../src/components/ui/ActionForm';
import { enumLabel } from '../src/lib/session-labels';

const render = (el: ReactElement) => renderToStaticMarkup(el);

const session = {
  agentType: 'OPENCODE',
  costUsd: 1,
  durationSeconds: 60,
  eventCount: 40,
  frictionScore: null as number | null,
  jiraKey: null,
  ownerDisplayName: 'Ann',
  ownerLogin: 'ann',
  repoName: 'app',
  sessionId: 'abc',
  shapeLabel: null,
  startedAt: new Date('2026-03-01T10:00:00Z'),
  status: 'ABANDONED',
};

const tables = {
  SessionsTable: (s: typeof session) =>
    createElement(SessionsTable, { currentPage: 1, sessions: [s] as never, total: 1 }),
  TeamSessionsTable: (s: typeof session) =>
    createElement(TeamSessionsTable, {
      currentPage: 1,
      sessions: [s] as never,
      slug: 'core',
      total: 1,
    }),
};

describe.each(Object.entries(tables))('%s friction', (_name, table) => {
  it('shows no band for a session that was never scored', () => {
    expect(render(table(session))).not.toContain('friction,');
  });

  it('shows the score on its 0-1 scale, not as a percentage', () => {
    const html = render(table({ ...session, frictionScore: 0.42 }));
    expect(html).toContain('friction, 0.42');
    expect(html).not.toContain('42%');
  });
});

describe.each(Object.entries(tables))('%s agent', (_name, table) => {
  it('names the agent that ran the session', () => {
    expect(render(table(session))).toContain('>opencode<');
  });
});

describe('Timeline', () => {
  const call = { eventType: 'PostToolUse', toolName: 'Bash', ts: session.startedAt };
  const timeline = (over: object) =>
    render(
      createElement(Timeline, {
        events: [{ ...call, ...over }] as never,
        session: { ...session, clearCount: 0, compactionCount: 0, endedAt: null } as never,
      }),
    );

  it('marks a failed call, and tells it from a denied one', () => {
    expect(timeline({ toolFailed: true })).toMatch(/bg-crit-soft[\s\S]*failed/);
    expect(timeline({ toolFailed: false, toolWasDenied: true })).toMatch(
      /bg-crit-soft[\s\S]*denied/,
    );
    expect(timeline({ toolFailed: null })).not.toContain('bg-crit-soft');
  });
});

describe('SessionVisuals', () => {
  const point = {
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    costUsd: 1,
    inputTokens: 1,
    model: 'opus',
    outputTokens: 1,
    subagent: false,
    subagentCalls: 0,
    toolCalls: 0,
    toolDenies: 0,
    toolErrors: 0,
    toolUnknown: 0,
    turn: 1,
  };
  const html = (...models: string[]) =>
    render(
      createElement(SessionVisuals, {
        points: [point, ...models.map((model) => ({ ...point, model, subagent: true, turn: 0 }))],
      }),
    );

  it('labels subagent usage as such, per model when there are several', () => {
    expect(html('haiku')).toContain('>Subagents<');
    expect(html('haiku')).not.toContain('T0');
    expect(html('haiku', 'sonnet')).toContain('Subagents (sonnet)');
  });
});

describe('ContributingSessions', () => {
  it('links the viewer’s sessions and only counts everyone else’s', () => {
    const html = render(
      createElement(ContributingSessions, {
        otherCount: 2,
        own: [
          {
            endedAt: null,
            sessionId: 'mine',
            startedAt: new Date('2026-03-01T10:00:00Z'),
            totalCostUsd: 1,
          },
        ],
      }),
    );
    expect([...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1])).toEqual(['/me/sessions/mine']);
    expect(html).toContain('2 sessions by other contributors');
  });
});

describe('ScopedTrendCharts', () => {
  const point = (day: string, sessionCount: number) => ({
    costUsd: 1,
    day: new Date(`${day}T00:00:00Z`),
    models: [],
    sessionCount,
  });

  it('draws the calendar for the selected period only', () => {
    const html = render(
      createElement(ScopedTrendCharts, {
        period: { end: new Date('2026-03-05T23:59:59.999Z'), start: new Date('2026-03-01') },
        points: [point('2026-03-01', 2), point('2026-03-04', 1)] as never,
      }),
    );
    const cells = [...html.matchAll(/data-tip="(\w{3}, \w{3} \d+, 2026\|\d+ sessions?)"/g)].map(
      (m) => m[1],
    );
    expect(cells).toEqual([
      // Weekday rows, so the Sunday of the first week comes last.
      'Mon, Mar 2, 2026|0 sessions',
      'Tue, Mar 3, 2026|0 sessions',
      'Wed, Mar 4, 2026|1 session',
      'Thu, Mar 5, 2026|0 sessions',
      'Sun, Mar 1, 2026|2 sessions',
    ]);
    expect(html).toContain('Sessions per day from Mar 1, 2026 to Mar 5, 2026');
  });

  it('labels session counts with whole numbers', () => {
    const html = render(
      createElement(ScopedTrendCharts, {
        period: { end: new Date('2026-03-02'), start: new Date('2026-03-01') },
        points: [point('2026-03-01', 1), point('2026-03-02', 1)] as never,
      }),
    );
    expect(html.slice(html.indexOf('Session burn'), html.indexOf('Trend data'))).not.toMatch(
      />\d+\.\d+</,
    );
  });
});

describe('submitKeepingFields', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('dispatches the form data itself, so React never runs its form reset', () => {
    class FakeFormData {
      constructor(
        readonly form: unknown,
        readonly submitter: unknown,
      ) {}
    }
    vi.stubGlobal('FormData', FakeFormData);
    const dispatch = vi.fn();
    const preventDefault = vi.fn();
    submitKeepingFields(
      {
        currentTarget: 'form' as never,
        nativeEvent: { submitter: 'button' } as never,
        preventDefault,
      },
      dispatch,
    );
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0]?.[0]).toEqual({ form: 'form', submitter: 'button' });
  });
});

describe('ShareSessionButton', () => {
  it('submits the share form itself, so a rejected share keeps what was typed', () => {
    vi.stubGlobal('FormData', class {});
    const onShare = vi.fn();
    const preventDefault = vi.fn();
    const form = ShareForm({ isPending: false, onShare, sessionId: 'abc' });
    form.props.onSubmit({ currentTarget: 'form', nativeEvent: {}, preventDefault });
    vi.unstubAllGlobals();
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(onShare).toHaveBeenCalledOnce();
  });

  it('says how long a grant lasts, and which ones an administrator approved', () => {
    const share = {
      expiresAt: new Date(Date.now() + 5.5 * 3_600_000),
      grantee: 'ann@example.com',
      id: 'g',
      ownShare: true,
      reason: null,
      userWide: false,
    };
    expect(shareNote(share)).toBe('5h left');
    expect(shareNote({ ...share, ownShare: false })).toBe('5h left · approved by an administrator');
    expect(shareNote({ ...share, ownShare: false, userWide: true })).toBe(
      '5h left · all your sessions · approved by an administrator',
    );
    expect(shareNote({ ...share, ownShare: false, reason: 'INC-1' })).toBe(
      '5h left · approved by an administrator · reason: INC-1',
    );
  });
});

it('a share made a moment ago reads as the period that was chosen', () => {
  const note = (hours: number) =>
    shareNote({
      expiresAt: new Date(Date.now() + hours * 3_600_000 - 5_000),
      grantee: 'bo',
      id: 'g',
      ownShare: true,
      reason: null,
      userWide: false,
    });
  expect([24 * 30, 24 * 7, 36, 24, 1].map(note)).toEqual([
    '30d left',
    '7d left',
    '36h left',
    '24h left',
    'expires soon',
  ]);
});

it('enumLabel turns stored enum values into words', () => {
  expect(['TIMED_OUT', 'accept_edits', 'ACTIVE'].map(enumLabel)).toEqual([
    'Timed out',
    'Accept edits',
    'Active',
  ]);
});
