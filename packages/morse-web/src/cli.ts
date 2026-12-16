import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { homedir, networkInterfaces } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLI_DIR = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = join(CLI_DIR, '..');
const SERVER_ENTRY = join(CLI_DIR, 'server.mjs');
const UI_DIR = join(CLI_DIR, 'ui');
const PACKAGE_JSON = join(PACKAGE_ROOT, 'package.json');

const MORSE_HOME = process.env.MORSE_HOME?.trim() || join(homedir(), '.morse');
const STATE_FILE = join(MORSE_HOME, 'server.json');
const LOG_DIR = join(MORSE_HOME, 'logs');
const LOG_FILE = join(LOG_DIR, 'server.log');

const DEFAULT_PORT = 4399;
const DEFAULT_HOST = '127.0.0.1';
const HEALTH_PATH = '/api/health';

interface ServerState {
  pid: number;
  port: number;
  host: string;
  url: string;
  startedAt: string;
  logFile: string;
  instance?: string;
}

interface Options {
  command: string;
  port?: number;
  host?: string;
  lan: boolean;
  foreground: boolean;
  open: boolean;
  follow: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

const colorEnabled = process.stdout.isTTY === true && process.env.NO_COLOR === undefined;
const paint = (code: number) => (text: string) =>
  colorEnabled ? `\u001b[${code}m${text}\u001b[0m` : text;
const dim = paint(2);
const bold = paint(1);
const cyan = paint(36);
const green = paint(32);
const yellow = paint(33);
const red = paint(31);

function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf('=');
  if (eq === -1 || !arg.startsWith('-')) {
    return [arg, undefined];
  }
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

function parsePort(raw: string, flag: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${flag}: ${raw}`);
  }
  return port;
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    command: 'start',
    lan: false,
    foreground: false,
    open: false,
    follow: false,
    force: false,
    json: false,
    help: false,
    version: false,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) break;

    const [flag, inline] = splitFlag(arg);
    const takeValue = (): string => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('-')) {
        throw new Error(`${flag} needs a value`);
      }
      index += 1;
      return next;
    };

    switch (flag) {
      case 'start':
      case 'serve':
      case 'stop':
      case 'restart':
      case 'status':
      case 'logs':
      case 'help':
      case 'version':
        options.command = flag;
        break;
      case '-p':
      case '--port':
        options.port = parsePort(takeValue(), flag);
        break;
      case '--host':
      case '--hostname':
        options.host = takeValue();
        break;
      case '--lan':
        options.lan = true;
        break;
      case '-f':
      case '--foreground':
        options.foreground = true;
        break;
      case '--open':
        options.open = true;
        break;
      case '--follow':
        options.follow = true;
        break;
      case '--force':
        options.force = true;
        break;
      case '--json':
        options.json = true;
        break;
      case '-h':
      case '--help':
        options.help = true;
        break;
      case '-v':
      case '--version':
        options.version = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}. Run \`morse --help\` for usage.`);
    }
  }

  return options;
}

function readVersion(): string {
  try {
    const raw = readFileSync(PACKAGE_JSON, 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function readState(): ServerState | null {
  try {
    if (!existsSync(STATE_FILE)) return null;
    const raw = readFileSync(STATE_FILE, 'utf8');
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

function writeState(state: ServerState): void {
  mkdirSync(MORSE_HOME, { recursive: true });
  writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function removeState(): void {
  try {
    if (existsSync(STATE_FILE)) {
      rmSync(STATE_FILE, { force: true });
    }
  } catch {
    // ignore
  }
}

function probeHostFor(host: string): string {
  if (host === '0.0.0.0' || host === '::' || host === '') {
    return '127.0.0.1';
  }
  return host;
}

function formatUrl(host: string, port: number): string {
  const displayHost = host === '0.0.0.0' ? '127.0.0.1' : host.includes(':') ? `[${host}]` : host;
  return `http://${displayHost}:${port}`;
}

function listLanUrls(port: number): string[] {
  const nets = networkInterfaces();
  const urls: string[] = [];
  for (const entries of Object.values(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family === 'IPv4' && !entry.internal) {
        urls.push(`http://${entry.address}:${port}`);
      }
    }
  }
  return urls;
}

async function isPortFree(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => resolve(false));
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

async function resolvePort(
  host: string,
  requestedPort: number | undefined,
  envPort: number | undefined,
): Promise<number> {
  if (requestedPort !== undefined) {
    if (!(await isPortFree(host, requestedPort))) {
      throw new Error(`Port ${requestedPort} on ${host} is already in use.`);
    }
    return requestedPort;
  }
  if (envPort !== undefined) {
    if (!(await isPortFree(host, envPort))) {
      throw new Error(`Port ${envPort} (MORSE_PORT) on ${host} is already in use.`);
    }
    return envPort;
  }
  for (let candidate = DEFAULT_PORT; candidate < DEFAULT_PORT + 50; candidate += 1) {
    if (await isPortFree(host, candidate)) {
      return candidate;
    }
  }
  throw new Error(`Could not find a free port starting at ${DEFAULT_PORT}.`);
}

async function probeHealth(
  host: string,
  port: number,
  expectedInstance?: string,
): Promise<boolean> {
  const url = `http://${probeHostFor(host)}:${port}${HEALTH_PATH}`;
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
    if (!res.ok) return false;
    const body = (await res.json()) as { ok?: boolean; instance?: string };
    if (body.ok !== true) return false;
    if (expectedInstance && body.instance !== expectedInstance) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailLog(lines = 25): string {
  try {
    if (!existsSync(LOG_FILE)) return '';
    const content = readFileSync(LOG_FILE, 'utf8');
    return content.split('\n').slice(-lines).join('\n').trim();
  } catch {
    return '';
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

async function stop(opts: { quiet?: boolean } = {}): Promise<number> {
  const state = readState();
  if (!state) {
    if (!opts.quiet) {
      console.log(`${dim('morse:')} not running (no state file at ${STATE_FILE}).`);
    }
    return 0;
  }

  if (!isPidAlive(state.pid)) {
    removeState();
    if (!opts.quiet) {
      console.log(`${dim('morse:')} cleaned up stale state (pid ${state.pid} is not running).`);
    }
    return 0;
  }

  try {
    process.kill(state.pid, 'SIGTERM');
  } catch {
    removeState();
    return 0;
  }

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (!isPidAlive(state.pid)) {
      removeState();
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
  removeState();
  if (!opts.quiet) {
    console.log(`${yellow('morse:')} force-stopped (pid ${state.pid}).`);
  }
  return 0;
}

async function start(options: Options): Promise<number> {
  if (!existsSync(SERVER_ENTRY)) {
    throw new Error(`Server bundle missing at ${SERVER_ENTRY}. Run \`npm run build\` first.`);
  }

  const existing = readState();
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
      removeState();
    }
  } else if (existing) {
    removeState();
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

    writeState({
      pid: child.pid ?? 0,
      port,
      host,
      url,
      startedAt: new Date().toISOString(),
      logFile: LOG_FILE,
      instance,
    });

    const forward = (signal: NodeJS.Signals) => {
      child.kill(signal);
    };
    process.on('SIGINT', forward);
    process.on('SIGTERM', forward);

    return new Promise((resolve) => {
      child.on('exit', (code) => {
        removeState();
        resolve(code ?? 0);
      });
    });
  }

  mkdirSync(LOG_DIR, { recursive: true });
  const logFd = openSync(LOG_FILE, 'a');
  const child = spawn(process.execPath, [SERVER_ENTRY], {
    env: childEnv,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  });
  child.unref();

  const pid = child.pid;
  if (!pid) {
    throw new Error('Failed to spawn Morse server process.');
  }

  const deadline = Date.now() + 25_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = tailLog();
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
    const tail = tailLog();
    throw new Error(
      `Timed out waiting for Morse server health check at ${url}${HEALTH_PATH}.\n${tail ? `\n${tail}` : ''}`,
    );
  }

  writeState({
    pid,
    port,
    host,
    url,
    startedAt: new Date().toISOString(),
    logFile: LOG_FILE,
    instance,
  });

  console.log(`${green('morse')} ${dim(`v${readVersion()}`)} listening on ${cyan(url)}`);
  if (host === '0.0.0.0') {
    for (const lanUrl of listLanUrls(port)) {
      console.log(`  ${dim('LAN:')} ${cyan(lanUrl)}`);
    }
  }
  console.log(`  ${dim('PID:')} ${pid}  ${dim('Logs:')} ${LOG_FILE}`);

  if (options.open) {
    openBrowser(url);
  }
  return 0;
}

async function status(options: Options): Promise<number> {
  const state = readState();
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
    if (state && !alive) removeState();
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
  if (!existsSync(LOG_FILE)) {
    console.log(`${dim('morse:')} no log file at ${LOG_FILE}`);
    return 0;
  }

  const initial = readFileSync(LOG_FILE, 'utf8');
  if (!options.follow) {
    process.stdout.write(initial.split('\n').slice(-100).join('\n'));
    return 0;
  }

  process.stdout.write(initial.split('\n').slice(-50).join('\n'));
  let offset = statSync(LOG_FILE).size;

  await new Promise<void>((resolve) => {
    const timer = setInterval(() => {
      try {
        const size = statSync(LOG_FILE).size;
        if (size > offset) {
          const content = readFileSync(LOG_FILE, 'utf8');
          process.stdout.write(content.slice(offset));
          offset = size;
        } else if (size < offset) {
          offset = 0;
        }
      } catch {
        // ignore transient read errors
      }
    }, 300);

    process.on('SIGINT', () => {
      clearInterval(timer);
      resolve();
    });
    process.on('SIGTERM', () => {
      clearInterval(timer);
      resolve();
    });
  });

  return 0;
}

function printHelp(): void {
  console.log(`
${bold('morse')} ${dim(`v${readVersion()}`)} — standalone browser host for Morse

${bold('USAGE')}
  morse [command] [options]

${bold('COMMANDS')}
  start            Start the Morse server daemon (default)
  serve            Alias for start
  stop             Stop the running daemon
  restart          Restart the daemon
  status           Show whether the server is running
  logs             Print the server log (--follow to tail)
  help             Show this help
  version          Print the version

${bold('OPTIONS')}
  -p, --port <n>   Web server port (default: ${DEFAULT_PORT}, next free if taken)
  --host <addr>    Bind address (default: ${DEFAULT_HOST})
  --lan            Bind 0.0.0.0 so the LAN can reach it
  -f, --foreground Run in the foreground
  --open           Open the browser once the server is healthy
  --force          Replace an already-running Morse daemon
  --json           Machine-readable output (status)
  --follow         Follow the log file (logs)
  -h, --help       Show this help
  -v, --version    Print the version

${bold('EXAMPLES')}
  morse --port 3020 --host 0.0.0.0
  morse start --lan --port 3020
  morse start --foreground --port 3020
  morse status
  morse logs --follow
  morse stop
`);
}

async function run(argv: string[]): Promise<number> {
  const options = parseArgs(argv);

  if (options.version || options.command === 'version') {
    console.log(readVersion());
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

run(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`${red('morse:')} ${message}`);
    process.exitCode = 1;
  });
