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
  DEFAULT_HOST,
  formatHelp,
  parseArgs,
  parsePort,
  type Options,
} from './args.js';
import {
  HEALTH_PATH,
  formatUrl,
  listLanUrls,
  probeHealth,
  requestShutdown,
  resolvePort,
  sleep,
} from './network.js';
import {
  isPidAlive,
  readAppendedBytes,
  readState,
  readVersion,
  removeState,
  resolveMorsePaths,
  tailLog,
  writeState,
} from './state.js';

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = join(CLI_DIR, '..');
const SERVER_ENTRY = join(CLI_DIR, 'server.mjs');
const UI_DIR = join(CLI_DIR, 'ui');
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');

const paths = resolveMorsePaths();

const colorEnabled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const paint = (code: number) => (text: string) =>
  colorEnabled ? `\u001b[${code}m${text}\u001b[0m` : text;
const dim = paint(2);
const bold = paint(1);
const cyan = paint(36);
const green = paint(32);
const yellow = paint(33);
export const red = paint(31);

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

async function stop(opts: { quiet?: boolean } = {}): Promise<number> {
  const state = readState(paths.stateFile);
  if (!state) {
    if (!opts.quiet) {
      console.log(`${dim('morse:')} not running (no state file at ${paths.stateFile}).`);
    }
    return 0;
  }

  if (!isPidAlive(state.pid)) {
    removeState(paths.stateFile);
    if (!opts.quiet) {
      console.log(`${dim('morse:')} cleaned up stale state (pid ${state.pid} is not running).`);
    }
    return 0;
  }

  // Try graceful HTTP shutdown first so Windows (where SIGTERM hard-kills
  // the process without running Node shutdown hooks) still disposes live PTYs.
  const gracefulRequested = await requestShutdown(
    state.host,
    state.port,
    state.instance,
  );
  if (gracefulRequested) {
    const gracefulDeadline = Date.now() + 3000;
    while (Date.now() < gracefulDeadline) {
      if (!isPidAlive(state.pid)) {
        removeState(paths.stateFile);
        if (!opts.quiet) {
          console.log(`${green('morse:')} stopped (pid ${state.pid}).`);
        }
        return 0;
      }
      await sleep(100);
    }
  }

  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    removeState(paths.stateFile);
    return 0;
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      removeState(paths.stateFile);
      if (!opts.quiet) {
        console.log(`${green('morse:')} stopped (pid ${state.pid}).`);
      }
      return 0;
    }
    await sleep(100);
  }

  try {
    process.kill(state.pid, 'SIGKILL');
  } catch {
    // ignore
  }
  removeState(paths.stateFile);
  if (!opts.quiet) {
    console.log(`${yellow('morse:')} force-stopped (pid ${state.pid}).`);
  }
  return 0;
}

async function start(options: Options): Promise<number> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`Server bundle missing at ${SERVER_ENTRY}. Run \`npm run build\` first.`);
  }

  const existing = readState(paths.stateFile);
  if (existing && isPidAlive(existing.pid)) {
    const healthy = await probeHealth(existing.host, existing.port, existing.instance);
    if (healthy) {
      if (options.force) {
        await stop({ quiet: true });
      } else {
        console.log(
          `${yellow('morse:')} already running on ${cyan(existing.url)} (pid ${existing.pid}).`,
        );
        console.log(dim('Run `morse restart` or pass `--force` to replace it.'));
        return 0;
      }
    } else {
      removeState(paths.stateFile);
    }
  } else if (existing) {
    removeState(paths.stateFile);
  }

  const envHost = process.env.MORSE_HOST?.trim() || undefined;
  const envPortRaw = process.env.MORSE_PORT?.trim();
  const envPort = envPortRaw ? parsePort(envPortRaw, 'MORSE_PORT') : undefined;

  const host = options.lan ? '0.0.0.0' : (options.host ?? envHost ?? DEFAULT_HOST);
  const port = await resolvePort(host, options.port, envPort);
  const instance = randomUUID();
  const url = formatUrl(host, port);

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    MORSE_HOST: host,
    HOST: host,
    MORSE_PORT: String(port),
    PORT: String(port),
    MORSE_INSTANCE: instance,
    MORSE_UI_DIR: existsSync(UI_DIR) ? UI_DIR : process.env.MORSE_UI_DIR,
  };

  if (options.foreground) {
    const child = spawn(process.execPath, [SERVER_ENTRY], {
      env: childEnv,
      stdio: 'inherit',
    });

    writeState(paths.stateFile, {
      pid: child.pid ?? 0,
      port,
      host,
      url,
      startedAt: new Date().toISOString(),
      logFile: paths.logFile,
      instance,
    });

    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);

    return new Promise((resolve) => {
      child.on('exit', (code) => {
        removeState(paths.stateFile);
        resolve(code ?? 0);
      });
    });
  }

  mkdirSync(paths.logDir, { recursive: true });
  const logFd = openSync(paths.logFile, 'a');
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(process.execPath, [SERVER_ENTRY], {
      env: childEnv,
      detached: true,
      stdio: ['ignore', logFd, logFd],
      windowsHide: true,
    });
    child.unref();
  } finally {
    closeSync(logFd);
  }

  const pid = child.pid;
  if (!pid) {
    throw new Error('Failed to spawn Morse server process.');
  }

  const deadline = Date.now() + 25_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = tailLog(paths.logFile);
      throw new Error(
        `Morse server exited during startup.\n${tail ? `\n${tail}` : ''}`,
      );
    }
    if (await probeHealth(host, port, instance)) {
      healthy = true;
      break;
    }
    await sleep(200);
  }

  if (!healthy) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // ignore
    }
    const tail = tailLog(paths.logFile);
    throw new Error(
      `Timed out waiting for Morse server health check at ${url}${HEALTH_PATH}.\n${tail ? `\n${tail}` : ''}`,
    );
  }

  writeState(paths.stateFile, {
    pid,
    port,
    host,
    url,
    startedAt: new Date().toISOString(),
    logFile: paths.logFile,
    instance,
  });

  console.log(`${green('morse')} ${dim(`v${readVersion(PACKAGE_JSON)}`)} listening on ${cyan(url)}`);
  if (host === '0.0.0.0') {
    for (const lanUrl of listLanUrls(port)) {
      console.log(`  ${dim('LAN:')} ${cyan(lanUrl)}`);
    }
  }
  console.log(`  ${dim('PID:')} ${pid}  ${dim('Logs:')} ${paths.logFile}`);

  if (options.open) {
    openBrowser(url);
  }
  return 0;
}

async function status(options: Options): Promise<number> {
  const state = readState(paths.stateFile);
  const alive = state ? isPidAlive(state.pid) : false;
  const healthy =
    state && alive ? await probeHealth(state.host, state.port, state.instance) : false;

  if (options.json) {
    console.log(
      JSON.stringify(
        {
          running: Boolean(state && alive && healthy),
          ...(state ?? {}),
          alive,
          healthy,
        },
        null,
        2,
      ),
    );
    return state && alive && healthy ? 0 : 1;
  }

  if (!state || !alive) {
    if (state && !alive) removeState(paths.stateFile);
    console.log(`${dim('morse:')} stopped`);
    return 1;
  }

  console.log(
    `${green('morse:')} running on ${cyan(state.url)} (pid ${state.pid}, healthy=${healthy})`,
  );
  console.log(`  ${dim('Bind:')} ${state.host}:${state.port}`);
  console.log(`  ${dim('Started:')} ${state.startedAt}`);
  console.log(`  ${dim('Logs:')} ${state.logFile}`);
  return healthy ? 0 : 1;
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
      return stop();
    case 'restart':
      await stop({ quiet: true });
      return start(options);
    case 'status':
      return status(options);
    case 'logs':
      return logs(options);
    default:
      printHelp();
      return 0;
  }
}
