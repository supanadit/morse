import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import {
  signalProcessTree,
  type ProcessTerminationResult,
} from './process-kill.js';
import { spawnCli } from './spawn-cli.js';

const DEFAULT_MAX_STDERR_CHARS = 4_000;

export interface StdioJsonClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Short protocol name used in error messages (e.g. `ACP`, `RPC`, `stream-json`). */
  label: string;
  /** Maximum trailing stderr characters retained for exit diagnostics. */
  maxStderrChars?: number;
  onMessage: (frame: Record<string, unknown>) => void;
  onExit?: (error: Error) => void;
}

/**
 * Shared NDJSON stdio subprocess transport used by protocol clients
 * (`AcpClient`, `RpcClient`, `StreamJsonClient`, `CodexAppServerClient`).
 *
 * Centralizes child process spawning (including Windows shell handling),
 * bounded stderr tail capture, line-delimited JSON parsing, safe writes,
 * and single-shot teardown.
 */
export class StdioJsonClient {
  private child?: ChildProcessWithoutNullStreams;
  private readline?: Interface;
  private exitPromise?: Promise<void>;
  private resolveExit?: () => void;
  private terminatePromise?: Promise<ProcessTerminationResult>;
  private stderrTail = '';
  private readonly maxStderrChars: number;

  constructor(private readonly options: StdioJsonClientOptions) {
    this.maxStderrChars = options.maxStderrChars ?? DEFAULT_MAX_STDERR_CHARS;
  }

  get isStarted(): boolean {
    return this.child !== undefined;
  }

  get isRunning(): boolean {
    return this.child !== undefined && !this.child.killed;
  }

  start(): void {
    if (this.child) {
      return;
    }

    this.stderrTail = '';
    this.terminatePromise = undefined;
    const child = spawnCli(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      // Own a POSIX process group so terminating the worker also stops its child tools.
      detached: process.platform !== 'win32',
    }) as ChildProcessWithoutNullStreams;
    this.child = child;
    this.exitPromise = new Promise<void>((resolve) => {
      this.resolveExit = resolve;
    });

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(
        -this.maxStderrChars,
      );
    });

    const rl = createInterface({ input: child.stdout });
    this.readline = rl;
    rl.on('line', (line) => this.handleLine(line));

    child.once('error', (error) => {
      if (this.child === child) {
        this.cleanup();
        this.options.onExit?.(error);
      }
      this.finishExit();
    });

    child.once('exit', (code, signal) => {
      if (this.child === child) {
        const detail = this.stderrTail.trim();
        const error = new Error(
          `${this.options.label} process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
            detail ? `: ${detail}` : ''
          }`,
        );
        this.cleanup();
        this.options.onExit?.(error);
      }
      this.finishExit();
    });
  }

  send(payload: unknown): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(
        new Error(`${this.options.label} client is not running.`),
      );
    }

    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  trySend(payload: unknown): boolean {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return false;
    }
    child.stdin.write(`${JSON.stringify(payload)}\n`);
    return true;
  }

  kill(signal?: NodeJS.Signals): boolean {
    const child = this.child;
    if (!child || child.killed) {
      return false;
    }
    return child.kill(signal);
  }

  /**
   * Signals the spawned process group (`SIGKILL` when `force` is true, else
   * `SIGTERM`) and waits strictly for the OS `exit` event (no timers or polling).
   */
  terminate(options?: {
    force?: boolean;
    reason?: string;
  }): Promise<ProcessTerminationResult> {
    if (this.terminatePromise) {
      return this.terminatePromise;
    }
    const child = this.child;
    const waitForExit = this.exitPromise;
    if (!child) {
      return Promise.resolve('already-exited');
    }

    const signal: NodeJS.Signals = options?.force ? 'SIGKILL' : 'SIGTERM';
    this.cleanup();
    this.options.onExit?.(
      new Error(
        options?.reason ??
          `${this.options.label} client terminated (${signal}).`,
      ),
    );

    const run = (async (): Promise<ProcessTerminationResult> => {
      if (!child.stdin.destroyed) {
        child.stdin.end();
      }
      const result = await signalProcessTree(child, signal);
      if (waitForExit && child.exitCode === null && child.signalCode === null) {
        await waitForExit;
      }
      return result;
    })();
    this.terminatePromise = run;
    return run;
  }

  async dispose(reason?: string): Promise<void> {
    const child = this.child;
    if (!child) {
      if (this.exitPromise) {
        await this.exitPromise;
      }
      return;
    }

    this.cleanup();
    this.options.onExit?.(
      new Error(reason ?? `${this.options.label} client disposed.`),
    );

    if (!child.killed) {
      child.stdin.end();
      await signalProcessTree(child, 'SIGTERM');
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) {
      return;
    }

    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return;
    }

    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return;
    }

    this.options.onMessage(raw as Record<string, unknown>);
  }

  private cleanup(): void {
    this.readline?.close();
    this.readline = undefined;
    this.child = undefined;
  }

  private finishExit(): void {
    const resolve = this.resolveExit;
    this.resolveExit = undefined;
    resolve?.();
  }
}
