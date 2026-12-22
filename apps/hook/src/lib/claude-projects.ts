import { type Dirent, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

/**
 * Returns the root of Claude Code's projects directory.
 * Override with CLAUDE_PROJECTS_DIR env var (used in tests).
 */
export function claudeProjectsDir(): string {
  return process.env.CLAUDE_PROJECTS_DIR ?? join(homedir(), '.claude', 'projects');
}

export type SessionFile = {
  path: string;
  sessionId: string; // filename without .jsonl
  projectDir: string; // the parent directory name (base64/slug of cwd)
};

/**
 * Lists the session transcripts, `<root>/<project>/<sessionId>.jsonl`. A session's
 * subagents are not sessions: see {@link listSubagentFiles}.
 * Never throws — returns empty array on any read error.
 * sessionId is the filename without the .jsonl extension.
 */
export function listSessionFiles(root?: string): SessionFile[] {
  const dir = root ?? claudeProjectsDir();
  const results: SessionFile[] = [];

  let projectDirs: string[];
  try {
    projectDirs = readdirSync(dir);
  } catch {
    return [];
  }

  for (const projectDir of projectDirs) {
    const projectPath = join(dir, projectDir);
    let stat: ReturnType<typeof statSync>;
    try {
      stat = statSync(projectPath);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) {
      continue;
    }

    let sessionFiles: string[];
    try {
      sessionFiles = readdirSync(projectPath);
    } catch {
      continue;
    }

    for (const fileName of sessionFiles) {
      if (!fileName.endsWith('.jsonl')) {
        continue;
      }
      const filePath = join(projectPath, fileName);
      let fileStat: ReturnType<typeof statSync>;
      try {
        fileStat = statSync(filePath);
      } catch {
        continue;
      }
      if (!fileStat.isFile()) {
        continue;
      }
      results.push({
        path: filePath,
        projectDir,
        sessionId: fileName.slice(0, -'.jsonl'.length),
      });
    }
  }

  return results;
}

/** A subagent's transcript is `agent-<id>.jsonl`; the id is the hook payload's `agent_id`. */
const SUBAGENT_FILE_RE = /^agent-([\w-]{1,128})\.jsonl$/;

/** The subagent id a transcript path names, or null when it is not a subagent's file. */
export function subagentIdFromPath(path: string): string | null {
  return SUBAGENT_FILE_RE.exec(basename(path))?.[1] ?? null;
}

/**
 * The transcripts of the subagents a session ran, sorted. Claude Code keeps them in
 * `<sessionId>/subagents/` next to `<sessionId>.jsonl`, sometimes one folder deeper;
 * their lines carry the PARENT's sessionId. Never throws, never follows a symlink.
 */
export function listSubagentFiles(transcriptPath: string): string[] {
  if (!transcriptPath.endsWith('.jsonl')) {
    return [];
  }
  const files: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // no subagents
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (entry.isFile() && subagentIdFromPath(path) !== null) {
        files.push(path);
      } else if (entry.isDirectory() && depth < 2) {
        walk(path, depth + 1);
      }
    }
  };
  walk(join(transcriptPath.slice(0, -'.jsonl'.length), 'subagents'), 0);
  return files.sort();
}
