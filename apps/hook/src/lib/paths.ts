import { chmodSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';

export function telemetryHome(): string {
  return process.env.AIOT_HOME ?? `${homedir()}/.aiot`;
}

/**
 * Create the telemetry home owner-only: it holds the token, event payloads and unredacted
 * per-session state. A default `~/.aiot` an earlier version (or another command) created
 * 0755 is narrowed too; a directory the user chose with AIOT_HOME keeps its own mode.
 */
export function ensureTelemetryHome(): void {
  const dir = telemetryHome();
  mkdirSync(dir, { mode: 0o700, recursive: true });
  if (process.env.AIOT_HOME === undefined) {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // not ours, or no POSIX modes
    }
  }
}

export function queuePath(): string {
  return `${telemetryHome()}/queue.db`;
}

export function identityPath(): string {
  return `${telemetryHome()}/identity.json`;
}

export function pausedPath(): string {
  return `${telemetryHome()}/paused`;
}

export function shipQueueDir(): string {
  return `${telemetryHome()}/ship-queue`;
}

/**
 * Root for per-adapter working state (codex's rollout cursors, gemini's token
 * accumulators). ONE directory so shared commands never name an agent: `purge`
 * removes this whole tree, and the next adapter that needs state inherits that
 * for free instead of being remembered — or forgotten, which is what left
 * unredacted per-session state behind the first time.
 */
export function agentStateRoot(): string {
  return `${telemetryHome()}/agent-state`;
}

/** Per-agent subdirectory under {@link agentStateRoot}. */
export function agentStateDir(agentType: string): string {
  return `${agentStateRoot()}/${agentType.toLowerCase()}`;
}

export function flusherStatePath(): string {
  return `${telemetryHome()}/flusher-state.json`;
}
