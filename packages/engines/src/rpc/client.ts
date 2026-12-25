import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import type { RpcCommand, RpcEventRecord, RpcResponseRecord } from './types.js';

export interface RpcClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export type RpcEventHandler = (record: RpcEventRecord) => void;

const MAX_STDERR_CHARS = 4_000;

/**
 * Stdio NDJSON/JSONL RPC client for Pi-family CLIs (`--mode rpc`).
 */
export class RpcClient {
  private child?: ChildProcessWithoutNullStreams;
  private readline?: Interface;
  private nextId = 1;
  private stderrTail = '';
  private readonly pending = new Map<string, PendingRequest>();
  private readonly listeners = new Set<RpcEventHandler>();
  private readonly exitListeners = new Set<(error: Error) => void>();

  constructor(private readonly options: RpcClientOptions) {}

  get isRunning(): boolean {
    return this.child !== undefined && !this.child.killed;
  }

  start(): void {
    if (this.child) {
      return;
    }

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
      this.failAll(error);
      this.cleanup();
    });

    child.once('exit', (code, signal) => {
      const detail = this.stderrTail.trim();
      const error = new Error(
        `RPC process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})${
          detail ? `: ${detail}` : ''
        }`,
      );
      this.failAll(error);
      this.cleanup();
    });
  }

  request<T = unknown>(command: RpcCommand): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('RPC client is not running.'));
    }

    const id = `rpc-${this.nextId++}`;
    const payload = { id, ...command };

    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
      });

      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          this.pending.delete(id);
          reject(error);
        }
      });
    });
  }

  onEvent(handler: RpcEventHandler): () => void {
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
    if (!child) {
      return;
    }

    this.failAll(new Error('RPC client disposed.'));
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

    if (!raw || typeof raw !== 'object') {
      return;
    }

    const record = raw as Record<string, unknown>;
    if (record['type'] === 'response') {
      const res = record as unknown as RpcResponseRecord;
      if (!res.id) return;
      const pending = this.pending.get(res.id);
      if (!pending) return;
      this.pending.delete(res.id);

      if (res.success === false) {
        pending.reject(
          new Error(
            res.error || `RPC command ${res.command ?? 'request'} failed`,
          ),
        );
        return;
      }

      pending.resolve(res.data);
      return;
    }

    if (typeof record['type'] === 'string') {
      const event = record as RpcEventRecord;
      for (const listener of [...this.listeners]) {
        listener(event);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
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
