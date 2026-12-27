import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface MorsePaths {
  morseHome: string;
  stateFile: string;
  logDir: string;
  logFile: string;
}

export interface ServerState {
  pid: number;
  port: number;
  host: string;
  url: string;
  startedAt: string;
  logFile: string;
  instance?: string;
}

export function resolveMorsePaths(env: NodeJS.ProcessEnv = process.env): MorsePaths {
  const morseHome = env.MORSE_HOME?.trim() || join(homedir(), '.morse');
  const logDir = join(morseHome, 'logs');
  return {
    morseHome,
    stateFile: join(morseHome, 'server.json'),
    logDir,
    logFile: join(logDir, 'server.log'),
  };
}

export function readVersion(packageJsonPath: string): string {
  try {
    const raw = readFileSync(packageJsonPath, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const stateChar = stat.slice(rparen + 2, rparen + 3);
        if (stateChar === 'Z' || stateChar === 'X') {
          return false;
        }
      }
    } catch {
      // Ignore if /proc is unavailable.
    }
  }
  return true;
}

export function readState(stateFile: string): ServerState | null {
  try {
    if (!existsSync(stateFile)) return null;
    const raw = readFileSync(stateFile, 'utf8');
    const parsed = JSON.parse(raw) as Partial<ServerState>;
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.host !== 'string' ||
      typeof parsed.url !== 'string'
    ) {
      return null;
    }
    return parsed as ServerState;
  } catch {
    return null;
  }
}

export function writeState(stateFile: string, state: ServerState): void {
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function removeState(stateFile: string): void {
  try {
    if (existsSync(stateFile)) {
      rmSync(stateFile, { force: true });
    }
  } catch {
    // ignore
  }
}

export function tailLog(logFile: string, lines = 25): string {
  try {
    if (!existsSync(logFile)) return '';
    const content = readFileSync(logFile, 'utf8');
    return content.split('\n').slice(-lines).join('\n').trim();
  } catch {
    return '';
  }
}

export interface AppendedChunk {
  /** UTF-8 decoded bytes appended since the previous offset. */
  chunk: string;
  /** New byte offset after reading. */
  nextOffset: number;
}

/**
 * Reads only the newly appended byte range from a log file, avoiding both
 * full-file re-reads and UTF-16 character vs. UTF-8 byte offset drift.
 * Automatically resets to offset 0 if the file was truncated or rotated.
 */
export function readAppendedBytes(
  logFile: string,
  previousOffset: number,
): AppendedChunk {
  const size = statSync(logFile).size;
  const start = size < previousOffset ? 0 : previousOffset;
  if (size <= start) {
    return { chunk: '', nextOffset: size };
  }

  const length = size - start;
  const buffer = Buffer.allocUnsafe(length);
  const fd = openSync(logFile, 'r');
  try {
    const bytesRead = readSync(fd, buffer, 0, length, start);
    return {
      chunk: buffer.subarray(0, bytesRead).toString('utf8'),
      nextOffset: start + bytesRead,
    };
  } finally {
    closeSync(fd);
  }
}
