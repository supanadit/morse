import { PendingRequestMap } from '../transport/pending-requests.js';
import type { ProcessTerminationResult } from '../transport/process-kill.js';
import { StdioJsonClient } from '../transport/stdio-json-client.js';
import type { RpcCommand, RpcEventRecord, RpcResponseRecord } from './types.js';

export interface RpcClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional per-request timeout in milliseconds (unset = no timeout). */
  requestTimeoutMs?: number;
}

export type RpcEventHandler = (record: RpcEventRecord) => void;

/**
 * Stdio NDJSON/JSONL RPC client for Pi-family CLIs (`--mode rpc`).
 */
export class RpcClient {
  private readonly transport: StdioJsonClient;
  private nextId = 1;
  private readonly pending = new PendingRequestMap<string, unknown>();
  private readonly listeners = new Set<RpcEventHandler>();
  private readonly exitListeners = new Set<(error: Error) => void>();

  constructor(private readonly options: RpcClientOptions) {
    this.transport = new StdioJsonClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      label: 'RPC',
      onMessage: (record) => this.handleMessage(record),
      onExit: (error) => this.failAll(error),
    });
  }

  get isRunning(): boolean {
    return this.transport.isRunning;
  }

  start(): void {
    this.transport.start();
  }

  request<T = unknown>(command: RpcCommand): Promise<T> {
    if (!this.transport.isRunning) {
      return Promise.reject(new Error('RPC client is not running.'));
    }

    const id = `rpc-${this.nextId++}`;
    const payload = { id, ...command };

    const promise = this.pending.track(
      id,
      `RPC command "${command.type}"`,
      this.options.requestTimeoutMs,
    ) as Promise<T>;

    this.transport.send(payload).catch((error: unknown) => {
      this.pending.reject(
        id,
        error instanceof Error ? error : new Error(String(error)),
      );
    });

    return promise;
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

  terminate(options?: {
    force?: boolean;
    reason?: string;
  }): Promise<ProcessTerminationResult> {
    return this.transport.terminate({
      force: options?.force,
      reason: options?.reason ?? 'RPC client terminated.',
    });
  }

  async dispose(): Promise<void> {
    await this.transport.dispose('RPC client disposed.');
  }

  private handleMessage(record: Record<string, unknown>): void {
    if (record['type'] === 'response') {
      const res = record as unknown as RpcResponseRecord;
      if (!res.id) return;

      if (res.success === false) {
        this.pending.reject(
          res.id,
          new Error(
            res.error || `RPC command ${res.command ?? 'request'} failed`,
          ),
        );
        return;
      }

      this.pending.resolve(res.id, res.data);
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
    this.pending.rejectAll(error);
    for (const listener of [...this.exitListeners]) {
      listener(error);
    }
  }
}
