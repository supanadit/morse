import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type {
  CreateTerminalRequest,
  EngineTuiAction,
  TerminalSessionInfo,
  TerminalStreamEvent,
} from '@morse/protocol';
import type { EnginesRuntime } from '../engines/engines-runtime.js';
import { BadRequestError, NotFoundError } from '../errors.js';

const MAX_BUFFER_CHARS = 128 * 1024;
const EXIT_RETAIN_MS = 30_000;
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const DEFAULT_INITIAL_INPUT_DELAY_MS = 800;

/**
 * Pure Python 3 stdlib PTY bridge.
 *
 * Avoids native npm addons (`node-pty` / node-gyp / gcc) while still giving
 * full pseudo-terminal semantics (raw mode, ANSI colors, cursor addressing,
 * window resize via TIOCSWINSZ + SIGWINCH, and clean process-group teardown).
 *
 * Framing:
 *   parent -> bridge (stdin JSON lines):
 *     {"t":"i","d":"<utf8>"}             write input
 *     {"t":"r","c":<cols>,"r":<rows>}    resize PTY
 *     {"t":"k"}                          terminate child
 *   bridge -> parent (stdout JSON lines):
 *     {"t":"d","d":"<base64>"}           raw PTY output bytes
 *     {"t":"x","c":<exitCode>}           child exited
 */
const PYTHON_PTY_BRIDGE = String.raw`
import base64
import errno
import fcntl
import json
import os
import pty
import select
import signal
import struct
import sys
import termios

def emit(obj):
    sys.stdout.write(json.dumps(obj, separators=(",", ":")) + "\n")
    sys.stdout.flush()

def set_winsize(fd, cols, rows):
    cols = max(1, int(cols))
    rows = max(1, int(rows))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

def main():
    cols = int(sys.argv[1])
    rows = int(sys.argv[2])
    cwd = sys.argv[3]
    cmd = sys.argv[4:]

    pid, master_fd = pty.fork()
    if pid == 0:
        try:
            if cwd:
                os.chdir(cwd)
            env = os.environ.copy()
            env.setdefault("TERM", "xterm-256color")
            env.setdefault("COLORTERM", "truecolor")
            os.execvpe(cmd[0], cmd, env)
        except Exception as err:
            sys.stderr.write(f"Failed to exec {cmd[0]}: {err}\n")
            sys.stderr.flush()
            os._exit(127)

    try:
        set_winsize(master_fd, cols, rows)
    except OSError:
        pass

    stdin_fd = sys.stdin.fileno()
    in_buf = b""
    exit_code = None

    def kill_child():
        for sig in (signal.SIGTERM, signal.SIGKILL):
            try:
                os.killpg(pid, sig)
                break
            except ProcessLookupError:
                break
            except PermissionError:
                try:
                    os.kill(pid, sig)
                except ProcessLookupError:
                    pass
                break

    def handle_signal(_signum, _frame):
        kill_child()

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)

    try:
        while True:
            rlist = [master_fd]
            if stdin_fd is not None:
                rlist.append(stdin_fd)
            try:
                ready, _, _ = select.select(rlist, [], [], 0.1)
            except (InterruptedError, OSError):
                ready = []

            if master_fd in ready:
                try:
                    chunk = os.read(master_fd, 4096)
                except OSError as err:
                    if err.errno == errno.EIO:
                        break
                    raise
                if not chunk:
                    break
                emit({"t": "d", "d": base64.b64encode(chunk).decode("ascii")})

            if stdin_fd is not None and stdin_fd in ready:
                try:
                    raw = os.read(stdin_fd, 4096)
                except OSError:
                    raw = b""
                if not raw:
                    stdin_fd = None
                    kill_child()
                    continue
                in_buf += raw
                while b"\n" in in_buf:
                    line, in_buf = in_buf.split(b"\n", 1)
                    if not line:
                        continue
                    try:
                        msg = json.loads(line.decode("utf-8"))
                    except Exception:
                        continue
                    kind = msg.get("t")
                    if kind == "i":
                        data = msg.get("d", "")
                        if isinstance(data, str) and data:
                            os.write(master_fd, data.encode("utf-8"))
                    elif kind == "r":
                        try:
                            set_winsize(master_fd, msg.get("c", cols), msg.get("r", rows))
                            os.killpg(pid, signal.SIGWINCH)
                        except OSError:
                            pass
                    elif kind == "k":
                        kill_child()

            wpid, status = os.waitpid(pid, os.WNOHANG)
            if wpid == pid:
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                elif os.WIFSIGNALED(status):
                    exit_code = 128 + os.WTERMSIG(status)
                # Drain any remaining bytes on the master fd
                while True:
                    try:
                        r, _, _ = select.select([master_fd], [], [], 0.02)
                        if not r:
                            break
                        chunk = os.read(master_fd, 4096)
                        if not chunk:
                            break
                        emit({"t": "d", "d": base64.b64encode(chunk).decode("ascii")})
                    except OSError:
                        break
                break
    finally:
        try:
            os.close(master_fd)
        except OSError:
            pass
        if exit_code is None:
            try:
                _, status = os.waitpid(pid, 0)
                if os.WIFEXITED(status):
                    exit_code = os.WEXITSTATUS(status)
                elif os.WIFSIGNALED(status):
                    exit_code = 128 + os.WTERMSIG(status)
            except ChildProcessError:
                exit_code = 0
        emit({"t": "x", "c": exit_code if exit_code is not None else 0})

if __name__ == "__main__":
    main()
`;

interface ManagedTerminal {
  info: TerminalSessionInfo;
  process: ChildProcessWithoutNullStreams;
  decoder: StringDecoder;
  listeners: Set<(event: TerminalStreamEvent) => void>;
  buffer: string;
  stdoutRemainder: string;
  exited: boolean;
  exitEvent?: { type: 'exit'; exitCode: number | null; signal?: string };
  initialInput?: string;
  initialInputDelayMs: number;
  initialInputSent: boolean;
  initialInputTimer?: ReturnType<typeof setTimeout>;
  cleanupTimer?: ReturnType<typeof setTimeout>;
}

export interface TerminalsRuntimeOptions {
  engines: EnginesRuntime;
  defaultCwd?: () => string;
  pythonBinary?: string;
  env?: () => NodeJS.ProcessEnv | undefined;
}

export class TerminalsRuntime {
  private readonly engines: EnginesRuntime;
  private readonly defaultCwd: () => string;
  private readonly pythonBinary: string;
  private readonly envProvider?: () => NodeJS.ProcessEnv | undefined;
  private readonly sessions = new Map<string, ManagedTerminal>();

  constructor(options: TerminalsRuntimeOptions) {
    this.engines = options.engines;
    this.defaultCwd = options.defaultCwd ?? (() => process.cwd());
    this.pythonBinary = options.pythonBinary ?? 'python3';
    this.envProvider = options.env;
  }

  /**
   * Launches an allowlisted engine TUI action inside a Python stdlib PTY.
   */
  create(request: CreateTerminalRequest): TerminalSessionInfo {
    const action = this.engines.resolveTuiAction(
      request.engineId,
      request.actionId,
    );
    if (!action) {
      throw new NotFoundError(
        `Unknown TUI action "${request.actionId}" for engine "${request.engineId}"`,
      );
    }
    return this.spawnAction(request.engineId, action, {
      cwd: request.cwd,
      cols: request.cols,
      rows: request.rows,
    });
  }

  /** Spawns a validated `EngineTuiAction`. Exposed for direct unit testing. */
  spawnAction(
    engineId: string,
    action: EngineTuiAction,
    options: { cwd?: string; cols?: number; rows?: number } = {},
  ): TerminalSessionInfo {
    if (!action.command.trim()) {
      throw new BadRequestError('TUI action command cannot be empty');
    }

    const id = randomUUID();
    const cwd = options.cwd?.trim() || this.defaultCwd();
    const cols = clampDim(options.cols, DEFAULT_COLS, 20, 400);
    const rows = clampDim(options.rows, DEFAULT_ROWS, 5, 200);
    const cmdArgs = [action.command, ...(action.args ?? [])];
    const commandLabel = cmdArgs.join(' ');
    const info: TerminalSessionInfo = {
      id,
      engineId,
      actionId: action.id,
      title: action.label,
      commandLabel,
      cwd,
    };

    const child = spawn(
      this.pythonBinary,
      ['-u', '-c', PYTHON_PTY_BRIDGE, String(cols), String(rows), cwd, ...cmdArgs],
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          ...(this.envProvider?.() ?? {}),
          TERM: 'xterm-256color',
          COLORTERM: 'truecolor',
        },
      },
    );

    const managed: ManagedTerminal = {
      info,
      process: child,
      decoder: new StringDecoder('utf8'),
      listeners: new Set(),
      buffer: '',
      stdoutRemainder: '',
      exited: false,
      initialInput: action.initialInput,
      initialInputDelayMs:
        action.initialInputDelayMs ?? DEFAULT_INITIAL_INPUT_DELAY_MS,
      initialInputSent: false,
    };
    this.sessions.set(id, managed);

    child.stdout.on('data', (chunk: Buffer) => {
      this.handleStdout(managed, chunk.toString('utf8'));
    });
    child.stderr.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      if (text) {
        this.emitData(managed, text);
      }
    });
    child.on('error', (error: Error) => {
      const hint =
        (error as NodeJS.ErrnoException).code === 'ENOENT'
          ? `Interactive TUI requires "${this.pythonBinary}" on this host.\r\n`
          : `Failed to start terminal: ${error.message}\r\n`;
      this.emitData(managed, hint);
      this.finalizeExit(managed, 1);
    });
    child.on('exit', (code, signal) => {
      if (!managed.exited) {
        this.finalizeExit(managed, code, signal ?? undefined);
      }
    });

    // If the command produces no initial output quickly, still deliver initialInput.
    if (managed.initialInput) {
      managed.initialInputTimer = setTimeout(() => {
        this.flushInitialInput(managed);
      }, Math.max(managed.initialInputDelayMs * 2, 2000));
    }

    return info;
  }

  subscribe(
    id: string,
    listener: (event: TerminalStreamEvent) => void,
  ): () => void {
    const managed = this.requireSession(id);
    if (managed.buffer) {
      listener({ type: 'data', data: managed.buffer });
    }
    if (managed.exitEvent) {
      listener(managed.exitEvent);
    }
    managed.listeners.add(listener);
    return () => {
      managed.listeners.delete(listener);
    };
  }

  write(id: string, data: string): void {
    const managed = this.requireSession(id);
    if (managed.exited) return;
    this.sendControl(managed, { t: 'i', d: data });
  }

  resize(id: string, cols: number, rows: number): void {
    const managed = this.requireSession(id);
    if (managed.exited) return;
    this.sendControl(managed, {
      t: 'r',
      c: clampDim(cols, DEFAULT_COLS, 20, 400),
      r: clampDim(rows, DEFAULT_ROWS, 5, 200),
    });
  }

  close(id: string): void {
    const managed = this.sessions.get(id);
    if (!managed) return;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    if (managed.cleanupTimer) {
      clearTimeout(managed.cleanupTimer);
      managed.cleanupTimer = undefined;
    }
    if (!managed.exited) {
      this.sendControl(managed, { t: 'k' });
      try {
        managed.process.kill('SIGTERM');
      } catch {
        // Ignore if already exited
      }
    }
    this.sessions.delete(id);
  }

  dispose(): void {
    for (const id of [...this.sessions.keys()]) {
      this.close(id);
    }
  }

  private requireSession(id: string): ManagedTerminal {
    const managed = this.sessions.get(id);
    if (!managed) {
      throw new NotFoundError(`Terminal session not found: ${id}`);
    }
    return managed;
  }

  private handleStdout(managed: ManagedTerminal, chunk: string): void {
    const combined = managed.stdoutRemainder + chunk;
    const lines = combined.split('\n');
    managed.stdoutRemainder = lines.pop() ?? '';
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg: { t?: string; d?: unknown; c?: unknown };
      try {
        msg = JSON.parse(line) as { t?: string; d?: unknown; c?: unknown };
      } catch {
        continue;
      }
      if (msg.t === 'd' && typeof msg.d === 'string') {
        const text = managed.decoder.write(Buffer.from(msg.d, 'base64'));
        if (text) {
          this.emitData(managed, text);
          this.scheduleInitialInputOnOutput(managed);
        }
      } else if (msg.t === 'x') {
        const tail = managed.decoder.end();
        if (tail) {
          this.emitData(managed, tail);
        }
        const exitCode = typeof msg.c === 'number' ? msg.c : null;
        this.finalizeExit(managed, exitCode);
      }
    }
  }

  private scheduleInitialInputOnOutput(managed: ManagedTerminal): void {
    if (!managed.initialInput || managed.initialInputSent) {
      return;
    }
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
    }
    managed.initialInputTimer = setTimeout(() => {
      this.flushInitialInput(managed);
    }, managed.initialInputDelayMs);
  }

  private flushInitialInput(managed: ManagedTerminal): void {
    if (!managed.initialInput || managed.initialInputSent || managed.exited) {
      return;
    }
    managed.initialInputSent = true;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    this.sendControl(managed, { t: 'i', d: managed.initialInput });
  }

  private sendControl(managed: ManagedTerminal, payload: object): void {
    if (managed.exited || !managed.process.stdin.writable) {
      return;
    }
    try {
      managed.process.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write failures on closing pipes
    }
  }

  private emitData(managed: ManagedTerminal, data: string): void {
    managed.buffer += data;
    if (managed.buffer.length > MAX_BUFFER_CHARS) {
      managed.buffer = managed.buffer.slice(-MAX_BUFFER_CHARS);
    }
    const event: TerminalStreamEvent = { type: 'data', data };
    for (const listener of [...managed.listeners]) {
      listener(event);
    }
  }

  private finalizeExit(
    managed: ManagedTerminal,
    exitCode: number | null,
    signal?: string,
  ): void {
    if (managed.exited) return;
    managed.exited = true;
    if (managed.initialInputTimer) {
      clearTimeout(managed.initialInputTimer);
      managed.initialInputTimer = undefined;
    }
    const exitEvent: TerminalStreamEvent = {
      type: 'exit',
      exitCode,
      ...(signal ? { signal } : {}),
    };
    managed.exitEvent = exitEvent;
    for (const listener of [...managed.listeners]) {
      listener(exitEvent);
    }
    managed.cleanupTimer = setTimeout(() => {
      this.sessions.delete(managed.info.id);
    }, EXIT_RETAIN_MS);
    managed.cleanupTimer.unref?.();
  }
}

function clampDim(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.round(value)));
}
