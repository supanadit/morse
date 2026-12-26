import { asObject as asRecord, asString } from '../native/shared/json.js';
import { PendingRequestMap } from '../transport/pending-requests.js';
import { StdioJsonClient } from '../transport/stdio-json-client.js';

export type CodexNotificationHandler = (
  method: string,
  params: Record<string, unknown>,
  reply?: (result: Record<string, unknown>) => void,
) => void;

/**
 * Stdio JSON-RPC client for Codex's native `codex app-server` protocol.
 */
export class CodexAppServerClient {
  private readonly transport: StdioJsonClient;
  private nextId = 1;
  private readonly pending = new PendingRequestMap<
    number,
    Record<string, unknown>
  >();
  private readonly listeners = new Set<CodexNotificationHandler>();
  private readonly requestTimeoutMs?: number;

  constructor(options: {
    command: string;
    args?: readonly string[];
    env?: NodeJS.ProcessEnv;
    /** Optional per-request timeout in milliseconds (unset = no timeout). */
    requestTimeoutMs?: number;
  }) {
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.transport = new StdioJsonClient({
      command: options.command,
      args: options.args,
      env: options.env,
      label: 'codex app-server',
      onMessage: (frame) => this.handleMessage(frame),
      onExit: (error) => this.failAll(error),
    });
  }

  get isRunning(): boolean {
    return this.transport.isRunning;
  }

  async start(): Promise<Record<string, unknown>> {
    if (this.transport.isStarted) {
      return {};
    }

    this.transport.start();

    const initialized = await this.call('initialize', {
      clientInfo: { name: 'morse', version: '1.0.0' },
    });
    this.notify('initialized');
    return initialized;
  }

  call(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    if (!this.transport.isRunning) {
      return Promise.reject(new Error('Codex app-server is not running.'));
    }

    const id = this.nextId++;
    const promise = this.pending.track(
      id,
      `Codex app-server "${method}"`,
      this.requestTimeoutMs,
    );
    this.transport.send({ id, method, params }).catch((error: unknown) => {
      this.pending.reject(
        id,
        error instanceof Error ? error : new Error(String(error)),
      );
    });
    return promise;
  }

  notify(method: string, params?: Record<string, unknown>): void {
    this.transport.trySend(params ? { method, params } : { method });
  }

  onNotification(handler: CodexNotificationHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async dispose(): Promise<void> {
    await this.transport.dispose('Codex app-server disposed.');
  }

  private handleMessage(frame: Record<string, unknown>): void {
    const method = frame['method'];
    const id = frame['id'];

    if (typeof method === 'string') {
      const params = asRecord(frame['params']) ?? {};
      const reply =
        typeof id === 'number' || typeof id === 'string'
          ? (result: Record<string, unknown>) => {
              this.transport.trySend({ id, result });
            }
          : undefined;
      for (const listener of [...this.listeners]) {
        listener(method, params, reply);
      }
      return;
    }

    if (typeof id === 'number') {
      if ('error' in frame && frame['error']) {
        const err = asRecord(frame['error']);
        const msg =
          asString(err?.['message']) ??
          `Codex app-server error (${String(err?.['code'] ?? 'unknown')})`;
        this.pending.reject(id, new Error(msg));
        return;
      }
      this.pending.resolve(id, asRecord(frame['result']) ?? {});
    }
  }

  private failAll(error: Error): void {
    this.pending.rejectAll(error);
  }
}
