import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Best-effort per-tmux-session command log (JSON Lines).
 *
 * Each tracked command writes a "start" record when it is sent and a "finish"
 * record when completion is detected, so a running command is visible as a
 * start record without a matching finish. Logging never throws and never
 * writes to stdout (the MCP stdio channel).
 */

export const MAX_COMMAND_CHARS = 2000;
export const MAX_TAIL_LINES = 5;
export const MAX_TAIL_LINE_CHARS = 500;
export const MAX_LOG_BYTES = 1024 * 1024;
export const ROTATED_FILES = 3;

export type CommandLogRecord = Record<string, unknown>;

/** Resolve the log directory from env, or null when logging is disabled. */
export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string | null {
  const configured = env.TMUX_MCP_LOG_DIR;
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (trimmed === '' || trimmed.toLowerCase() === 'off') return null;
    return trimmed;
  }
  let user = env.USER;
  try {
    user = os.userInfo().username || user;
  } catch {
    // userInfo() can throw when the uid has no passwd entry; fall back to $USER
  }
  return path.join(os.tmpdir(), `tmux-mcp-${sanitizeSessionName(user || 'unknown')}`, 'command-logs');
}

/** Turn a tmux session name into a safe file name component. */
export function sanitizeSessionName(name: string): string {
  const cleaned = name.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 100);
  return cleaned === '' ? 'unnamed' : cleaned;
}

/**
 * Log file for a session. Names that sanitizing changed get a short hash of the
 * original name, so 'a/b' and 'a_b' do not share (and interleave in) one file.
 */
export function logFilePath(dir: string, sessionName: string): string {
  const safe = sanitizeSessionName(sessionName);
  const suffix = safe === sessionName
    ? ''
    : `-${crypto.createHash('sha1').update(sessionName).digest('hex').slice(0, 8)}`;
  return path.join(dir, `${safe}${suffix}.log`);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}...[+${text.length - max} chars]` : text;
}

/** Last few non-blank output lines, each clipped to a sane length. */
export function tailLines(lines: string[] | undefined): string[] {
  if (!lines) return [];
  const kept = lines.map(l => l.replace(/\s+$/, '')).filter(l => l.trim() !== '');
  return kept.slice(-MAX_TAIL_LINES).map(l => clip(l, MAX_TAIL_LINE_CHARS));
}

export function clipCommand(command: string): string {
  return clip(command, MAX_COMMAND_CHARS);
}

let reportedError = false;
function reportError(error: unknown): void {
  if (reportedError) return; // one stderr line per process is enough
  reportedError = true;
  console.error(`[tmux-mcp] command log write failed (further errors are not reported): ${error instanceof Error ? error.message : String(error)}`);
}

/** Test hook: allow the one-shot stderr report to fire again. */
export function resetCommandLogErrorState(): void {
  reportedError = false;
  ensuredDirs.clear();
}

const ensuredDirs = new Set<string>();

function rotate(file: string): void {
  for (let i = ROTATED_FILES; i >= 1; i--) {
    const from = i === 1 ? file : `${file}.${i - 1}`;
    try {
      fs.renameSync(from, `${file}.${i}`); // overwrites the oldest
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
}

/** Append one record to the session's log file, rotating by size. Never throws. */
export function appendRecord(dir: string, sessionName: string, record: CommandLogRecord): void {
  try {
    if (!ensuredDirs.has(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      // The default lives under a shared temp dir with a predictable name:
      // refuse a symlink or a directory owned by someone else.
      const st = fs.lstatSync(dir);
      if (!st.isDirectory() || (typeof process.getuid === 'function' && st.uid !== process.getuid())) {
        throw new Error(`log directory ${dir} is not a directory owned by the current user`);
      }
      ensuredDirs.add(dir);
    }
    const file = logFilePath(dir, sessionName);
    const line = `${JSON.stringify(record)}\n`;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
    if (size > 0 && size + Buffer.byteLength(line) > MAX_LOG_BYTES) {
      rotate(file);
    }
    fs.appendFileSync(file, line, { mode: 0o600 });
  } catch (error) {
    ensuredDirs.delete(dir); // retry directory creation next time
    reportError(error);
  }
}

export interface CommandLogInput {
  id: string;
  paneId: string;
  command: string;
  startTime: Date;
  /** Raw-mode commands have no completion tracking and never get a finish record. */
  raw?: boolean;
}

export interface CommandLogFinish {
  status: string;
  exitCode?: number;
  outputLines?: string[];
}

export interface CommandLogHandle {
  finish(result: CommandLogFinish): void;
}

const pending = new Set<Promise<void>>();

/** Wait until all queued log writes have been attempted (used by tests and shutdown). */
export async function flushCommandLog(): Promise<void> {
  while (pending.size > 0) {
    await Promise.allSettled([...pending]);
  }
}

/**
 * Begin logging a command. Returns null when logging is disabled. The session
 * name is resolved asynchronously (resolveSession) so the caller is never
 * delayed; writes for one command are chained so start always precedes finish.
 */
export function beginCommandLog(
  input: CommandLogInput,
  resolveSession: (paneId: string) => Promise<string>
): CommandLogHandle | null {
  const dir = resolveLogDir();
  if (!dir) return null;

  let chain: Promise<string> = Promise.resolve(input.paneId)
    .then(resolveSession)
    .catch(() => 'unknown');

  const enqueue = (build: (session: string) => CommandLogRecord): void => {
    const previous = chain;
    const next = previous.then(session => {
      appendRecord(dir, session, build(session));
      return session;
    });
    chain = next.catch(() => 'unknown');
    const tracked: Promise<void> = next.then(() => undefined, () => undefined).finally(() => pending.delete(tracked));
    pending.add(tracked);
  };

  const base = (session: string) => ({
    id: input.id,
    session,
    pane: input.paneId,
    start: input.startTime.toISOString(),
    cmd: clipCommand(input.command),
  });

  enqueue(session => ({ event: 'start', ...base(session), ...(input.raw ? { raw: true } : {}) }));

  let finished = false; // concurrent status checks may both observe completion
  return {
    finish(result: CommandLogFinish) {
      if (finished) return;
      finished = true;
      const end = new Date();
      enqueue(session => ({
        event: 'finish',
        ...base(session),
        end: end.toISOString(),
        durationMs: end.getTime() - input.startTime.getTime(),
        status: result.status,
        ...(result.exitCode !== undefined ? { exit: result.exitCode } : {}),
        tail: tailLines(result.outputLines),
      }));
    },
  };
}
