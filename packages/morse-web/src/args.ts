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
`;
}
