import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  statSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  daemonUrl,
  isPidAlive,
  morseDaemonPaths,
  readDaemonState,
  removeDaemonState,
} from '@morse/core';
import type { ControlResponse, DaemonStatus } from '@morse/protocol';
import {
  DEFAULT_HOST,
  formatHelp,
  parseArgs,
  parsePort,
  type Options,
} from './args.js';
import { askDaemon } from './control.js';
import { readAppendedBytes, tailLog } from './logs.js';
import {
  HEALTH_PATH,
  listLanUrls,
  probeHealth,
  resolvePort,
  sleep,
} from './network.js';

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = join(CLI_DIR, '..');
const SERVER_ENTRY = join(CLI_DIR, 'server.mjs');
const UI_DIR = join(CLI_DIR, 'ui');
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');

const paths = morseDaemonPaths();

const colorEnabled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const paint = (code: number) => (text: string) =>
  colorEnabled ? `\u001b[${code}m${text}\u001b[0m` : text;
const dim = paint(2);
const bold = paint(1);
const cyan = paint(36);
const green = paint(32);
const yellow = paint(33);
export const red = paint(31);

function readVersion(packageJsonPath: string): string {
  try {
    const parsed = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      version?: string;
    };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin'
      ? 'open'
      : process.platform === 'win32'
        ? 'cmd'
        : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
  } catch {
    // non-fatal
  }
}

function printBusy(reply: ControlResponse | null): void {
  console.error(`${red('morse:')} ${reply?.message ?? 'The daemon did not answer.'}`);
  for (const session of reply?.status.activeSessions ?? []) {
    console.error(
      `  ${dim('•')} ${session.title || session.id} ${dim(`(${session.engine}, ${session.phase})`)}`,
    );
  }
  console.error(dim('  Pass --force to interrupt those sessions.'));
}

function printSessions(status: DaemonStatus): void {
  const { sessions } = status;
  const external = sessions.externalTurns > 0 ? `, ${sessions.externalTurns} external` : '';
  console.log(
    `  ${dim('Sessions:')} ${sessions.hot} loaded, ${bold(String(sessions.activeTurns))} running${external}, ${sessions.queued} queued`,
  );
}

/**
 * `morse stop` parks while this daemon owns live turns, and only terminates
 * when nothing would be interrupted — or when the caller asked for that.
 * Turns running in an engine Morse merely observes (`externalTurns`) never
 * keep the daemon alive, because terminating cannot end them.
 */
export function planStop(
  status: DaemonStatus,
  options: Pick<Options, 'all' | 'force'>,
): 'park' | 'shutdown' {
  if (options.all || options.force) return 'shutdown';
  return status.sessions.activeTurns > 0 ? 'park' : 'shutdown';
}

/** Waits for the daemon pid to disappear so a respawn cannot race the socket. */
async function waitForExit(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return false;
}

async function followLogs(options: Options): Promise<number> {
  return logs({ ...options, follow: true, json: false });
}

async function start(options: Options): Promise<number> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`Server bundle missing at ${SERVER_ENTRY}. Run \`npm run build\` first.`);
  }

  const running = await askDaemon(paths.controlPath, { cmd: 'status' });

  if (running) {
    if (options.force) {
      const stopped = await askDaemon(paths.controlPath, { cmd: 'shutdown', force: true });
      if (!stopped?.ok) {
        printBusy(stopped);
        return 1;
      }
      if (!(await waitForExit(stopped.status.pid))) {
        console.error(`${red('morse:')} daemon (pid ${stopped.status.pid}) did not exit.`);
        return 1;
      }
    } else if (running.status.mode === 'parked') {
      return reattach(running.status, options);
    } else {
      console.log(
        `${yellow('morse:')} already running on ${cyan(running.status.url)} (pid ${running.status.pid}).`,
      );
      console.log(dim('Run `morse restart` to re-bind it, or pass `--force` to replace it.'));
      if (options.open) openBrowser(running.status.url);
      return options.foreground ? followLogs(options) : 0;
    }
  } else if (readDaemonState(paths.stateFile)) {
    removeDaemonState(paths.stateFile);
  }

  return spawnDaemon(options);
}

/**
 * Resumes a parked daemon: the listener comes back, the sessions never left.
 * The stored port is tried first so browser tabs reconnect on their own origin;
 * a taken port falls back to the next free one, and the browser is reopened.
 */
async function reattach(previous: DaemonStatus, options: Options): Promise<number> {
  // A live daemon keeps its binding: `MORSE_PORT`/`MORSE_HOST` are cold-start
  // defaults, and only explicit flags may move a running surface.
  const host = options.lan ? '0.0.0.0' : (options.host ?? previous.host);
  const requestedPort = options.port;

  let reply = await askDaemon(paths.controlPath, {
    cmd: 'resume',
    host,
    ...(requestedPort === undefined ? {} : { port: requestedPort }),
  });
  if (!reply?.ok) {
    const freePort = await resolvePort(host, undefined, undefined, requestedPort ?? previous.port);
    reply = await askDaemon(paths.controlPath, { cmd: 'resume', host, port: freePort });
  }
  if (!reply?.ok) {
    console.error(`${red('morse:')} ${reply?.message ?? 'Failed to resume the Morse listener.'}`);
    return 1;
  }

  const status = reply.status;
  console.log(`${green('morse')} re-attached to the running daemon (pid ${status.pid}).`);
  console.log(`  ${dim('Serving:')} ${cyan(status.url)}`);
  printSessions(status);
  if (options.open || status.url !== previous.url) {
    openBrowser(status.url);
  }
  return options.foreground ? followLogs(options) : 0;
}

async function spawnDaemon(options: Options): Promise<number> {
  const envHost = process.env.MORSE_HOST?.trim() || undefined;
  const envPortRaw = process.env.MORSE_PORT?.trim();
  const envPort = envPortRaw ? parsePort(envPortRaw, 'MORSE_PORT') : undefined;
  const host = options.lan ? '0.0.0.0' : (options.host ?? envHost ?? DEFAULT_HOST);
  const port = await resolvePort(host, options.port, envPort);
  const instance = randomUUID();

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MORSE_HOST: host,
    HOST: host,
    MORSE_PORT: String(port),
    PORT: String(port),
    MORSE_INSTANCE: instance,
    MORSE_UI_DIR: existsSync(UI_DIR) ? UI_DIR : process.env.MORSE_UI_DIR,
  };

  mkdirSync(paths.logDir, { recursive: true });
  const logFd = openSync(paths.logFile, 'a');
  let pid: number | undefined;
  try {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: childEnv,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
    pid = child.pid;
  } finally {
    closeSync(logFd);
  }
  if (!pid) {
    throw new Error('Failed to spawn the Morse daemon process.');
  }

  const url = daemonUrl(host, port);
  const deadline = Date.now() + 25_000;
  while (Date.now() < deadline) {
    if (await probeHealth(host, port, instance)) {
      console.log(
        `${green('morse')} ${dim(`v${readVersion(PACKAGE_JSON)}`)} listening on ${cyan(url)}`,
      );
      if (host === '0.0.0.0') {
        for (const lanUrl of listLanUrls(port)) {
          console.log(`  ${dim('LAN:')} ${cyan(lanUrl)}`);
        }
      }
      console.log(`  ${dim('PID:')} ${pid}  ${dim('Logs:')} ${paths.logFile}`);
      if (options.open) openBrowser(url);
      return options.foreground ? followLogs(options) : 0;
    }
    if (!isPidAlive(pid)) {
      const tail = tailLog(paths.logFile);
      throw new Error(
        `Morse daemon exited during startup.${tail ? `\n\n${tail}` : ''}`,
      );
    }
    await sleep(200);
  }

  const tail = tailLog(paths.logFile);
  throw new Error(
    `Timed out waiting for the Morse health check at ${url}${HEALTH_PATH}.${tail ? `\n\n${tail}` : ''}`,
  );
}

/**
 * `morse stop` never interrupts live work: with active turns the daemon parks
 * its listener and keeps running them. `--all` (or `--force`) terminates, and
 * refuses unless the sessions were explicitly allowed to be interrupted.
 */
async function stop(options: Options): Promise<number> {
  const current = await askDaemon(paths.controlPath, { cmd: 'status' });
  if (!current) {
    if (readDaemonState(paths.stateFile)) removeDaemonState(paths.stateFile);
    console.log(`${dim('morse:')} not running.`);
    return 0;
  }

  if (planStop(current.status, options) === 'park') {
    const parked = await askDaemon(paths.controlPath, { cmd: 'park' });
    if (!parked?.ok) {
      console.error(`${red('morse:')} ${parked?.message ?? 'Failed to park the daemon.'}`);
      return 1;
    }
    console.log(
      `${green('morse:')} stopped serving (pid ${parked.status.pid}); ${bold(String(current.status.sessions.activeTurns))} session(s) keep running in the background.`,
    );
    console.log(dim('  `morse start` re-attaches. `morse stop --all --force` interrupts them.'));
    return 0;
  }

  const stopped = await askDaemon(paths.controlPath, { cmd: 'shutdown', force: options.force });
  if (!stopped?.ok) {
    printBusy(stopped);
    return 1;
  }
  if (!(await waitForExit(stopped.status.pid))) {
    console.error(
      `${yellow('morse:')} shutdown accepted; pid ${stopped.status.pid} is still exiting.`,
    );
    return 1;
  }
  console.log(`${green('morse:')} stopped (pid ${stopped.status.pid}).`);
  return 0;
}

async function restart(options: Options): Promise<number> {
  const current = await askDaemon(paths.controlPath, { cmd: 'status' });
  if (!current) {
    return start(options);
  }
  if (options.all) {
    const previous = current.status;
    const stopped = await stop(options);
    if (stopped !== 0) return stopped;
    // A cold restart is still a restart: rebind where the daemon just was, so
    // open tabs and bookmarks survive and a stale `MORSE_PORT` cannot strand
    // the user without a daemon. Explicit flags still win.
    return start({
      ...options,
      force: false,
      ...(options.port === undefined ? { port: previous.port } : {}),
      ...(options.host === undefined && !options.lan
        ? {
            host: previous.host === '0.0.0.0' ? undefined : previous.host,
            lan: previous.host === '0.0.0.0',
          }
        : {}),
    });
  }
  await askDaemon(paths.controlPath, { cmd: 'park' });
  return start({ ...options, force: false });
}

async function status(options: Options): Promise<number> {
  const reply = await askDaemon(paths.controlPath, { cmd: 'status' });
  const state = readDaemonState(paths.stateFile);
  const alive = state ? isPidAlive(state.pid) : false;

  const healthy =
    reply && reply.status.mode === 'serving'
      ? await probeHealth(reply.status.host, reply.status.port, reply.status.instance)
      : false;

  if (options.json) {
    console.log(
      JSON.stringify(
        reply
          ? {
              running: true,
              alive: true,
              healthy,
              ...reply.status,
              logFile: state?.logFile ?? null,
            }
          : { running: false, alive, healthy: false, ...(state ?? {}) },
        null,
        2,
      ),
    );
    return reply ? 0 : 1;
  }

  if (!reply) {
    if (state && !alive) removeDaemonState(paths.stateFile);
    console.log(`${dim('morse:')} stopped`);
    return 1;
  }

  const snapshot = reply.status;
  const mode = snapshot.mode === 'parked' ? yellow('parked') : green('serving');
  const health = snapshot.mode === 'serving' ? `, healthy=${healthy}` : '';
  console.log(
    `${green('morse:')} running on ${cyan(snapshot.url)} (pid ${snapshot.pid}, ${mode}${health})`,
  );
  console.log(`  ${dim('Bind:')} ${snapshot.host}:${snapshot.port}`);
  console.log(`  ${dim('Started:')} ${snapshot.startedAt}`);
  printSessions(snapshot);
  for (const session of snapshot.activeSessions) {
    console.log(
      `  ${dim('•')} ${session.title || session.id} ${dim(`(${session.engine}, ${session.phase})`)}`,
    );
  }
  if (snapshot.mode === 'parked') {
    console.log(dim('  `morse start` re-attaches and serves the UI again.'));
  }
  return 0;
}

async function logs(options: Options): Promise<number> {
  if (!existsSync(paths.logFile)) {
    console.log(`${dim('morse:')} no log file at ${paths.logFile}`);
    return 0;
  }

  const initial = readFileSync(paths.logFile, 'utf8');
  if (!options.follow) {
    process.stdout.write(initial.split('\n').slice(-100).join('\n'));
    return 0;
  }

  process.stdout.write(initial.split('\n').slice(-50).join('\n'));
  let offset = statSync(paths.logFile).size;

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      try {
        const { chunk, nextOffset } = readAppendedBytes(paths.logFile, offset);
        if (chunk.length > 0) {
          process.stdout.write(chunk);
        }
        offset = nextOffset;
      } catch {
        // ignore transient read errors
      }
    }, 300);

    const stopFollowing = () => {
      clearInterval(timer);
      resolve();
    };
    process.once('SIGINT', stopFollowing);
    process.once('SIGTERM', stopFollowing);
  });

  return 0;
}

function printHelp(): void {
  console.log(formatHelp(readVersion(PACKAGE_JSON), { bold, dim }));
}

export async function runCli(argv: string[]): Promise<number> {
  const options = parseArgs(argv);

  if (options.version || options.command === 'version') {
    console.log(readVersion(PACKAGE_JSON));
    return 0;
  }
  if (options.help || options.command === 'help') {
    printHelp();
    return 0;
  }

  switch (options.command) {
    case 'start':
    case 'serve':
      return start(options);
    case 'stop':
      return stop(options);
    case 'restart':
      return restart(options);
    case 'status':
      return status(options);
    case 'logs':
      return logs(options);
    default:
      printHelp();
      return 0;
  }
}
