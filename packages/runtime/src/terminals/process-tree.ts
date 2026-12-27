import { execFile, execFileSync } from 'node:child_process';
import type { IPty } from './pty.js';

export interface ProcessRow {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
}

const SIGKILL_AFTER_MS = 1_500;

export function readProcessTable(): ProcessRow[] {
  if (process.platform === 'win32') {
    return [];
  }
  let raw: string;
  try {
    raw = execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,sid='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    });
  } catch {
    return [];
  }
  return parseProcessTable(raw);
}

export function parseProcessTable(raw: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of raw.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$/.exec(line);
    if (!match) {
      continue;
    }
    rows.push({
      pid: Number.parseInt(match[1]!, 10),
      ppid: Number.parseInt(match[2]!, 10),
      pgid: Number.parseInt(match[3]!, 10),
      sid: Number.parseInt(match[4]!, 10),
    });
  }
  return rows;
}

export function descendantRows(
  root: number,
  table: ProcessRow[],
): ProcessRow[] {
  const children = new Map<number, ProcessRow[]>();
  for (const row of table) {
    const list = children.get(row.ppid);
    if (!list) {
      children.set(row.ppid, [row]);
    } else {
      list.push(row);
    }
  }
  const result: ProcessRow[] = [];
  const queue = [root];
  const seen = new Set([root]);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of children.get(current) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      result.push(child);
      queue.push(child.pid);
    }
  }
  return result;
}

export function sessionRows(
  sessionId: number,
  table: ProcessRow[],
): ProcessRow[] {
  return table.filter((row) => row.sid === sessionId && row.pid !== sessionId);
}

export function signalProcess(pid: number, signal: NodeJS.Signals): void {
  if (pid <= 1 || pid === process.pid) return;
  try {
    process.kill(pid, signal);
  } catch {
    // Process already exited or inaccessible.
  }
}

export function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  if (pgid <= 1 || pgid === process.pid) return;
  try {
    process.kill(-pgid, signal);
  } catch {
    // Process group already exited or inaccessible.
  }
}

/**
 * Terminates a PTY shell and its entire process tree cleanly across platforms.
 *
 * - On Windows, `@lydell/node-pty` throws if a signal argument is passed to
 *   `pty.kill()`, so we call `pty.kill()` with no args and also issue a hidden
 *   `taskkill /T /F` (`windowsHide: true`) to ensure no child console processes
 *   linger.
 * - On POSIX, we send `SIGTERM` to the PTY's process group and descendants,
 *   then escalate to `SIGKILL` for any stragglers still in the PTY session.
 */
export function killPtyTree(
  pty: IPty | undefined,
  options: { immediate?: boolean } = {},
): void {
  if (!pty) return;
  const pid = pty.pid;

  if (process.platform === 'win32') {
    try {
      pty.kill();
    } catch {
      // Ignore if already exited.
    }
    if (typeof pid === 'number' && pid > 0) {
      try {
        const child = execFile(
          'taskkill',
          ['/pid', String(pid), '/T', '/F'],
          { windowsHide: true },
          () => {
            // Ignore non-zero exit when the process already terminated.
          },
        );
        child.unref?.();
      } catch {
        // Ignore if taskkill is unavailable.
      }
    }
    return;
  }

  const table = readProcessTable();
  const descendants =
    typeof pid === 'number' && pid > 1 ? descendantRows(pid, table) : [];
  const groups = new Set<number>();
  if (typeof pid === 'number' && pid > 1) {
    groups.add(pid);
  }
  for (const row of descendants) {
    if (row.pgid > 1) {
      groups.add(row.pgid);
    }
  }

  for (const pgid of groups) {
    signalGroup(pgid, 'SIGTERM');
  }
  for (const row of descendants) {
    signalProcess(row.pid, 'SIGTERM');
  }
  try {
    pty.kill('SIGTERM');
  } catch {
    // Ignore if already exited.
  }

  const forceKill = () => {
    const latest = readProcessTable();
    const stragglers =
      typeof pid === 'number' && pid > 1 ? sessionRows(pid, latest) : [];
    for (const row of stragglers) {
      signalProcess(row.pid, 'SIGKILL');
    }
    if (typeof pid === 'number' && pid > 1) {
      signalGroup(pid, 'SIGKILL');
      signalProcess(pid, 'SIGKILL');
    }
  };

  if (options.immediate) {
    forceKill();
    return;
  }

  const timer = setTimeout(forceKill, SIGKILL_AFTER_MS);
  timer.unref?.();
}
