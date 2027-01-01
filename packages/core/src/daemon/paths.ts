import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { morseDataDir } from '../session/data-dir.js';

/** Filesystem surface the daemon state file, logs and control socket live on. */
export interface DaemonPaths {
  dataDir: string;
  stateFile: string;
  logDir: string;
  logFile: string;
  controlPath: string;
}

/**
 * Control channel between the `morse` CLI and the daemon. A filesystem socket
 * is used instead of an admin HTTP endpoint so it stays reachable while the
 * public listener is parked, and is loopback-by-construction when Morse is
 * bound to `0.0.0.0`.
 *
 * On POSIX the socket lives in a `run/` directory the daemon keeps at `0700`,
 * so the channel is protected by directory permissions from the moment the
 * socket file is created — a post-bind `chmod` would leave a race window in a
 * world-traversable data dir. Windows named pipes are hashed from the data dir
 * so several `$MORSE_HOME` daemons can coexist (a flat global namespace).
 */
export function morseControlPath(
  env: { MORSE_HOME?: string | undefined } = process.env,
  platform: string = process.platform,
): string {
  const dataDir = morseDataDir(env);
  if (platform !== 'win32') {
    return join(dataDir, 'run', 'control.sock');
  }
  const digest = createHash('sha256').update(dataDir).digest('hex').slice(0, 12);
  return `\\\\.\\pipe\\morse-control-${digest}`;
}

export function morseDaemonPaths(
  env: { MORSE_HOME?: string | undefined } = process.env,
  platform: string = process.platform,
): DaemonPaths {
  const dataDir = morseDataDir(env);
  const logDir = join(dataDir, 'logs');
  return {
    dataDir,
    stateFile: join(dataDir, 'server.json'),
    logDir,
    logFile: join(logDir, 'server.log'),
    controlPath: morseControlPath(env, platform),
  };
}

/** Loopback host to probe when the daemon binds a wildcard address. */
export function probeHostFor(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '') {
    return '127.0.0.1';
  }
  return host;
}

export function daemonUrl(host: string, port: number): string {
  const displayHost =
    host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return `http://${displayHost}:${port}`;
}
