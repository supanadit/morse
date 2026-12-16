import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import type {
  AcpAuthenticateParams,
  AcpInitializeParams,
  AcpInitializeResult,
  AcpSessionCancelParams,
  AcpSessionCloseParams,
  AcpSessionDeleteParams,
  AcpSessionForkParams,
  AcpSessionForkResult,
  AcpSessionListParams,
  AcpSessionListResult,
  AcpSessionLoadParams,
  AcpSessionLoadResult,
  AcpSessionNewParams,
  AcpSessionNewResult,
  AcpSessionPromptParams,
  AcpSessionPromptResult,
  AcpSessionSetModeParams,
  AcpSetConfigOptionParams,
  JsonRpcNotification,
  JsonRpcRequest,
  JsonRpcResponse,
} from './acp-types.js';

export type AcpServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

export interface AcpClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  onServerRequest?: AcpServerRequestHandler;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
}

export type AcpNotificationHandler = (params: unknown) => void;

/**
 * Stdio JSON-RPC 2.0 client for Agent Client Protocol (ACP) servers.
 */
export class AcpClient {
  private child?: ChildProcessWithoutNullStreams;
  private readline?: Interface;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly notificationHandlers = new Map<
    string,
    Set<AcpNotificationHandler>
  >();
  private capabilities?: AcpInitializeResult;

  constructor(private readonly options: AcpClientOptions) {}

  get isRunning(): boolean {
    return this.child !== undefined && !this.child.killed;
  }

  get initializeResult(): AcpInitializeResult | undefined {
    return this.capabilities;
  }

  async start(
    params: AcpInitializeParams = {
      protocolVersion: 1,
      clientCapabilities: {},
    },
  ): Promise<AcpInitializeResult> {
    if (this.child) {
      if (this.capabilities) {
        return this.capabilities;
      }
      throw new Error('ACP client is already starting.');
    }

    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      cwd: this.options.cwd,
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform === 'win32' ? { shell: true, windowsHide: true } : {}),
    });
    this.child = child;
    child.stderr.resume();

    const rl = createInterface({ input: child.stdout });
    this.readline = rl;
    rl.on('line', (line) => this.handleLine(line));

    child.once('error', (error) => {
      this.rejectAll(error);
      this.cleanup();
    });

    child.once('exit', (code, signal) => {
      this.rejectAll(
        new Error(
          `ACP process exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
      this.cleanup();
    });

    const result = await this.request<AcpInitializeResult>('initialize', params);
    this.capabilities = result;
    return result;
  }

  async newSession(params: AcpSessionNewParams): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>('session/new', {
      mcpServers: [],
      ...params,
    });
  }

  async loadSession(
    params: AcpSessionLoadParams,
  ): Promise<AcpSessionLoadResult> {
    return this.request<AcpSessionLoadResult>('session/load', {
      mcpServers: [],
      ...params,
    });
  }

  async listSessions(
    params: AcpSessionListParams = {},
  ): Promise<AcpSessionListResult> {
    return this.request<AcpSessionListResult>('session/list', params);
  }

  async prompt(
    params: AcpSessionPromptParams,
  ): Promise<AcpSessionPromptResult> {
    return this.request<AcpSessionPromptResult>('session/prompt', params);
  }

  async cancel(params: AcpSessionCancelParams): Promise<void> {
    await this.notify('session/cancel', params);
  }

  async forkSession(
    params: AcpSessionForkParams,
  ): Promise<AcpSessionForkResult> {
    return this.request<AcpSessionForkResult>('session/fork', params);
  }

  async closeSession(params: AcpSessionCloseParams): Promise<void> {
    await this.request('session/close', params);
  }

  async deleteSession(params: AcpSessionDeleteParams): Promise<void> {
    await this.request('session/delete', params);
  }

  async setConfigOption(params: AcpSetConfigOptionParams): Promise<void> {
    await this.request('session/set_config_option', params);
  }

  async setMode(params: AcpSessionSetModeParams): Promise<void> {
    await this.request('session/set_mode', params);
  }

  async authenticate(params: AcpAuthenticateParams): Promise<unknown> {
    return this.request('authenticate', params);
  }

  onNotification(
    method: string,
    handler: AcpNotificationHandler,
  ): () => void {
    let handlers = this.notificationHandlers.get(method);
    if (!handlers) {
      handlers = new Set();
      this.notificationHandlers.set(method, handlers);
    }
    handlers.add(handler);
    return () => {
      handlers.delete(handler);
      if (handlers.size === 0) {
        this.notificationHandlers.delete(method);
      }
    };
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) {
      return;
    }

    this.rejectAll(new Error('ACP client disposed.'));
    this.cleanup();

    if (!child.killed) {
      child.stdin.end();
      child.kill();
    }
  }

  private request<T>(method: string, params?: unknown): Promise<T> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('ACP client is not running.'));
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };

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

  private notify(method: string, params?: unknown): Promise<void> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('ACP client is not running.'));
    }

    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params }),
    };

    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          reject(error);
          return;
        }
        resolve();
      });
    });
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

    if (!raw || typeof raw !== 'object') {
      return;
    }

    const message = raw as Record<string, unknown>;
    const msgId = message['id'];
    const msgMethod = message['method'];
    const hasId = typeof msgId === 'number' || typeof msgId === 'string';
    const hasMethod = typeof msgMethod === 'string';

    // Server-to-client JSON-RPC request (e.g. session/request_permission).
    if (hasId && hasMethod) {
      this.handleIncomingRequest(msgId, msgMethod, message['params']);
      return;
    }

    if (typeof msgId === 'number') {
      const pending = this.pending.get(msgId);
      if (!pending) {
        return;
      }
      this.pending.delete(msgId);

      const response = raw as JsonRpcResponse;
      if (response.error) {
        pending.reject(
          new Error(`ACP error (${response.error.code}): ${response.error.message}`),
        );
        return;
      }

      pending.resolve(response.result);
      return;
    }

    if (hasMethod) {
      const handlers = this.notificationHandlers.get(msgMethod);
      if (!handlers) {
        return;
      }
      for (const handler of [...handlers]) {
        handler(message['params']);
      }
    }
  }

  private handleIncomingRequest(
    id: string | number,
    method: string,
    params: unknown,
  ): void {
    if (
      this.options.onServerRequest &&
      (method === 'session/request_permission' ||
        method === 'elicitation/create')
    ) {
      void this.options.onServerRequest(method, params).then(
        (result) => {
          this.writeResponse(id, result);
        },
        (error: unknown) => {
          this.writeErrorResponse(
            id,
            -32603,
            error instanceof Error ? error.message : String(error),
          );
        },
      );
      return;
    }

    if (method === 'session/request_permission') {
      this.writeResponse(id, { outcome: { outcome: 'cancelled' } });
      return;
    }

    if (method === 'elicitation/create') {
      this.writeResponse(id, { action: 'cancel' });
      return;
    }

    this.writeErrorResponse(id, -32601, `Method not found: ${method}`);
  }

  private writeResponse(id: string | number, result: unknown): void {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return;
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, result })}\n`);
  }

  private writeErrorResponse(
    id: string | number,
    code: number,
    message: string,
  ): void {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return;
    }
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } })}\n`,
    );
  }

  private rejectAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  private cleanup(): void {
    this.readline?.close();
    this.readline = undefined;
    this.child = undefined;
    this.capabilities = undefined;
  }
}
