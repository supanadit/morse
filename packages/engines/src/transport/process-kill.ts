import { execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type ProcessTerminationResult = 'killed' | 'already-exited';

/**
 * Signals an entire spawned process tree without timers or polling.
 *
 * On POSIX, children spawned with `detached: true` lead their own process
 * group, so signaling `-pid` tears down grandchild tool processes alongside
 * the worker. On Windows, `taskkill /T /F` terminates the process tree.
 */
export async function signalProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): Promise<ProcessTerminationResult> {
  const pid = child.pid;
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) {
    return 'already-exited';
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync(
        'taskkill',
        ['/pid', String(pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])],
        { windowsHide: true },
      );
      return 'killed';
    } catch {
      return child.exitCode !== null || child.signalCode !== null
        ? 'already-exited'
        : 'killed';
    }
  }

  try {
    process.kill(-pid, signal);
    return 'killed';
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ESRCH') {
      try {
        process.kill(pid, signal);
        return 'killed';
      } catch (inner: unknown) {
        if ((inner as NodeJS.ErrnoException)?.code === 'ESRCH') {
          return 'already-exited';
        }
        throw inner;
      }
    }
    throw error;
  }
}
