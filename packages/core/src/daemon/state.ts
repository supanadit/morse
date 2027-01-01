import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import type { DaemonMode } from '@morse/protocol';

/**
 * `<data dir>/server.json` — written by the daemon only, read by the CLI.
 * The control socket stays authoritative for liveness; this record carries the
 * URL, the log path and the serving mode for `status`, `logs` and crash triage.
 */
export interface DaemonState {
  pid: number;
  port: number;
  host: string;
  url: string;
  startedAt: string;
  logFile: string;
  instance?: string;
  mode: DaemonMode;
}

export function readDaemonState(stateFile: string): DaemonState | null {
  try {
    if (!existsSync(stateFile)) return null;
    const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as Partial<DaemonState>;
    if (
      typeof parsed.pid !== 'number' ||
      typeof parsed.port !== 'number' ||
      typeof parsed.host !== 'string' ||
      typeof parsed.url !== 'string' ||
      typeof parsed.startedAt !== 'string' ||
      typeof parsed.logFile !== 'string'
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      port: parsed.port,
      host: parsed.host,
      url: parsed.url,
      startedAt: parsed.startedAt,
      logFile: parsed.logFile,
      ...(typeof parsed.instance === 'string' ? { instance: parsed.instance } : {}),
      mode: parsed.mode === 'parked' ? 'parked' : 'serving',
    };
  } catch {
    return null;
  }
}

/** Temp-file + rename so a reader never observes a half-written record. */
export function writeDaemonState(stateFile: string, state: DaemonState): void {
  mkdirSync(dirname(stateFile), { recursive: true });
  const tempPath = `${stateFile}.${process.pid}.tmp`;
  writeFileSync(tempPath, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  renameSync(tempPath, stateFile);
}

export function removeDaemonState(stateFile: string): void {
  try {
    rmSync(stateFile, { force: true });
  } catch {
    // Best-effort cleanup of a file the daemon no longer owns.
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
