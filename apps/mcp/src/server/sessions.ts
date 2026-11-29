import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';

import type { McpPrincipal } from '../auth/verify';

/**
 * In-memory MCP sessions (docs/mcp/DESIGN.md 4.3). Stateful and single replica by
 * decision: a restart drops them, clients get 404 on the old id and re-initialize,
 * and nothing security-relevant lives here (confirmations and approvals are in the
 * database).
 *
 * A session is bound to (user, client, token family). Every request still verifies
 * its own bearer token; the binding only stops a session id from being USED with
 * someone else's token. A mismatch is rejected for that request alone and the session
 * is left intact (review F12), so learning a session id never lets anyone end it.
 */

export type SessionBinding = { userId: string; clientId: string; familyId: string };

export type McpSession = {
  id: string;
  binding: SessionBinding;
  transport: WebStandardStreamableHTTPServerTransport;
  server: Server;
  createdAt: number;
  lastSeenAt: number;
};

export const SESSION_IDLE_MS = 30 * 60_000;
export const MAX_SESSIONS_PER_USER = 10;
export const MAX_SESSIONS_TOTAL = 2_000;

/** 256 random bits, base64url: unguessable. */
export function newSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let s = '';
  for (const b of bytes) {
    s += String.fromCharCode(b);
  }
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
}

export function bindingMatches(a: SessionBinding, b: SessionBinding): boolean {
  return a.userId === b.userId && a.clientId === b.clientId && a.familyId === b.familyId;
}

export class SessionStore {
  private readonly sessions = new Map<string, McpSession>();
  private sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly opts: {
      idleMs?: number;
      maxPerUser?: number;
      maxTotal?: number;
      now?: () => number;
    } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  get size(): number {
    return this.sessions.size;
  }

  get(id: string): McpSession | undefined {
    return this.sessions.get(id);
  }

  touch(session: McpSession): void {
    session.lastSeenAt = this.now();
  }

  /**
   * Register a session. Past the per-(user, client) or global cap the least recently seen sessions
   * are closed first, so one user (or one flood of initialize calls) cannot exhaust memory.
   */
  add(session: Omit<McpSession, 'createdAt' | 'lastSeenAt'>): McpSession {
    const now = this.now();
    const full: McpSession = { ...session, createdAt: now, lastSeenAt: now };
    this.sessions.set(full.id, full);

    const mine = [...this.sessions.values()]
      // Per (user, client), not per user (review F12): one rogue client of a user must not
      // be able to evict that user's session in another client, which may hold an approved
      // tier-2 confirmation bound to it. The global cap still bounds total memory.
      .filter(
        (s) =>
          s.binding.userId === full.binding.userId && s.binding.clientId === full.binding.clientId,
      )
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    for (const old of mine.slice(
      0,
      Math.max(0, mine.length - (this.opts.maxPerUser ?? MAX_SESSIONS_PER_USER)),
    )) {
      void this.close(old.id);
    }
    const max = this.opts.maxTotal ?? MAX_SESSIONS_TOTAL;
    if (this.sessions.size > max) {
      const oldest = [...this.sessions.values()].sort((a, b) => a.lastSeenAt - b.lastSeenAt);
      for (const old of oldest.slice(0, this.sessions.size - max)) {
        void this.close(old.id);
      }
    }
    this.ensureSweeper();
    return full;
  }

  /** Forget a session and close its transport and server. Idempotent, never throws. */
  async close(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) {
      return;
    }
    this.sessions.delete(id);
    try {
      await s.transport.close();
    } catch {
      // closing a half-open transport must not break eviction
    }
    try {
      await s.server.close();
    } catch {
      // as above
    }
  }

  /** Forget without closing (the transport already closed itself, e.g. DELETE). */
  forget(id: string): void {
    this.sessions.delete(id);
  }

  /** Close every session idle longer than the idle window. */
  async sweep(): Promise<number> {
    const cutoff = this.now() - (this.opts.idleMs ?? SESSION_IDLE_MS);
    const stale = [...this.sessions.values()].filter((s) => s.lastSeenAt < cutoff);
    await Promise.all(stale.map((s) => this.close(s.id)));
    return stale.length;
  }

  private ensureSweeper(): void {
    if (this.sweeper) {
      return;
    }
    this.sweeper = setInterval(() => {
      void this.sweep();
    }, 60_000);
    this.sweeper.unref?.();
  }

  async closeAll(): Promise<void> {
    if (this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
    await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
  }

  /** The principal-independent view used by tests. */
  ids(): string[] {
    return [...this.sessions.keys()];
  }
}

export type SessionPrincipalView = Pick<McpPrincipal, 'userId'> & {
  channel: Pick<McpPrincipal['channel'], 'clientId' | 'familyId'>;
};

export function bindingOf(p: SessionPrincipalView): SessionBinding {
  return { clientId: p.channel.clientId, familyId: p.channel.familyId, userId: p.userId };
}
