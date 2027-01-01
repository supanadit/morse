import type { ProcessTerminationResult } from '../transport/process-kill.js';
import { StdioJsonClient } from '../transport/stdio-json-client.js';
import type { StreamJsonRecord } from './types.js';

export interface StreamJsonClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
}

export type StreamJsonRecordHandler = (record: StreamJsonRecord) => void;

/**
 * Bidirectional NDJSON stdio client for CLIs speaking Claude Code's
 * `--input-format stream-json --output-format stream-json` protocol.
 */
export class StreamJsonClient {
  private readonly transport: StdioJsonClient;
  private readonly listeners = new Set<StreamJsonRecordHandler>();
  private readonly exitListeners = new Set<(error: Error) => void>();

  constructor(options: StreamJsonClientOptions) {
    this.transport = new StdioJsonClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      label: 'stream-json',
      onMessage: (raw) => this.handleMessage(raw),
      onExit: (error) => this.notifyExit(error),
    });
  }

  get isRunning(): boolean {
    return this.transport.isRunning;
  }

  start(): void {
    this.transport.start();
  }

  send(payload: unknown): Promise<void> {
    return this.transport.send(payload);
  }

  interrupt(): void {
    this.transport.kill('SIGINT');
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

  terminate(options?: {
    force?: boolean;
    reason?: string;
  }): Promise<ProcessTerminationResult> {
    return this.transport.terminate({
      force: options?.force,
      reason: options?.reason ?? 'stream-json client terminated.',
    });
  }

  async dispose(): Promise<void> {
    await this.transport.dispose('stream-json client disposed.');
  }

  private handleMessage(raw: Record<string, unknown>): void {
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
}
