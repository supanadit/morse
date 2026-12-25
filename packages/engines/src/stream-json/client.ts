import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import type { StreamJsonRecord } from './types.js';

export interface StreamJsonClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type StreamJsonRecordHandler = (record: StreamJsonRecord) => void;

const MAX_STDERR_CHARS = 4_000;

/**
 * Bidirectional NDJSON stdio client for CLIs speaking Claude Code's
 * `--input-format stream-json --output-format stream-json` protocol.
 */
export class StreamJsonClient {
  private child?: ChildProcessWithoutNullStreams;
  private readline?: Interface;
  private stderrTail = '';
  private readonly listeners = new Set<StreamJsonRecordHandler>();
  private readonly exitListeners = new Set<(error: Error) => void>();

  constructor(private readonly options: StreamJsonClientOptions) {}

  get isRunning(): boolean {
    return this.child !== undefined && !this.child.killed;
  }

  start(): void {
    if (this.child) return;

    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform === 'win32'
        ? { shell: true, windowsHide: true }
        : {}),
    });
    this.child = child;

    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(
        -MAX_STDERR_CHARS,
      );
    });

    const rl = createInterface({ input: child.stdout });
    this.readline = rl;
    rl.on('line', (line) => this.handleLine(line));

    child.once('error', (error) => {
      this.notifyExit(error);
      this.cleanup();
    });

    child.once('exit', (code, signal) => {
      const detail = this.stderrTail.trim();
      this.notifyExit(
        new Error(
          `stream-json process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
            detail ? `: ${detail}` : ''
          }`,
        ),
      );
      this.cleanup();
    });
  }

  send(payload: unknown): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('stream-json client is not running.'));
    }
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  interrupt(): void {
    if (this.child && !this.child.killed) {
      this.child.kill('SIGINT');
    }
  }

  onRecord(handler: StreamJsonRecordHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  onExit(handler: (error: Error) => void): () => void {
    this.exitListeners.add(handler);
    return () => {
      this.exitListeners.delete(handler);
    };
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.notifyExit(new Error('stream-json client disposed.'));
    this.cleanup();
    if (!child.killed) {
      child.stdin.end();
      child.kill();
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const record = raw as StreamJsonRecord;
    if (typeof record.type !== 'string') return;
    for (const listener of [...this.listeners]) {
      listener(record);
    }
  }

  private notifyExit(error: Error): void {
    for (const listener of [...this.exitListeners]) {
      listener(error);
    }
  }

  private cleanup(): void {
    this.readline?.close();
    this.readline = undefined;
    this.child = undefined;
  }
}
