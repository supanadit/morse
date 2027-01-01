export const DEFAULT_PORT = 4399;
export const DEFAULT_HOST = '127.0.0.1';

export interface Options {
  command: string;
  port?: number;
  host?: string;
  lan: boolean;
  foreground: boolean;
  open: boolean;
  follow: boolean;
  all: boolean;
  force: boolean;
  json: boolean;
  help: boolean;
  version: boolean;
}

export function splitFlag(arg: string): [string, string | undefined] {
  const eq = arg.indexOf('=');
  if (eq === -1 || !arg.startsWith('-')) {
    return [arg, undefined];
  }
  return [arg.slice(0, eq), arg.slice(eq + 1)];
}

export function parsePort(raw: string, flag: string): number {
  const port = Number(raw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port for ${flag}: ${raw}`);
  }
  return port;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    command: 'start',
    lan: false,
    foreground: false,
    open: false,
    follow: false,
    all: false,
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
      case '--all':
        options.all = true;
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

export interface HelpColors {
  bold: (text: string) => string;
  dim: (text: string) => string;
}

export function formatHelp(version: string, colors: HelpColors): string {
  const { bold, dim } = colors;
  return `
${bold('morse')} ${dim(`v${version}`)} — standalone browser host for Morse

${bold('USAGE')}
  morse [command] [options]

${bold('COMMANDS')}
  start            Start the Morse daemon, or re-attach to a parked one (default)
  serve            Alias for start
  stop             Stop serving; running sessions keep working in the background
  stop --all       Terminate the daemon and every session it owns
  restart          Stop serving, then re-attach on the same sessions (--all: cold restart)
  status           Show the daemon mode, URL and live session census
  logs             Print the server log (--follow to tail)
  help             Show this help
  version          Print the version

${bold('OPTIONS')}
  -p, --port <n>   Web server port (default: ${DEFAULT_PORT}, next free if taken)
  --host <addr>    Bind address (default: ${DEFAULT_HOST})
  --lan            Bind 0.0.0.0 so the LAN can reach it
  -f, --foreground Start, then follow the log (Ctrl-C detaches, it does not stop)
  --open           Open the browser once the server is healthy
  --all            Terminate instead of parking (stop, restart)
  --force          Interrupt running sessions / replace a running daemon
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
  morse stop                # sessions keep running, start to re-attach
  morse stop --all --force  # interrupt and terminate everything
`;
}
