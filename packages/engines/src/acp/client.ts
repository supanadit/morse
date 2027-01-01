import { PendingRequestMap } from '../transport/pending-requests.js';
import type { ProcessTerminationResult } from '../transport/process-kill.js';
import { StdioJsonClient } from '../transport/stdio-json-client.js';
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
} from './types.js';

export type AcpServerRequestHandler = (
  method: string,
  params: unknown,
) => Promise<unknown>;

export interface AcpClientOptions {
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** Optional per-request timeout in milliseconds (unset = no timeout). */
  requestTimeoutMs?: number;
  onServerRequest?: AcpServerRequestHandler;
}

export type AcpNotificationHandler = (params: unknown) => void;

/**
 * Stdio JSON-RPC 2.0 client for Agent Client Protocol (ACP) servers.
 */
export class AcpClient {
  private readonly transport: StdioJsonClient;
  private nextId = 1;
  private readonly pending = new PendingRequestMap<number, unknown>();
  private readonly notificationHandlers = new Map<
    string,
    Set<AcpNotificationHandler>
  >();
  private capabilities?: AcpInitializeResult;

  constructor(private readonly options: AcpClientOptions) {
    this.transport = new StdioJsonClient({
      command: options.command,
      args: options.args,
      cwd: options.cwd,
      env: options.env,
      label: 'ACP',
      onMessage: (message) => this.handleMessage(message),
      onExit: (error) => {
        this.capabilities = undefined;
        this.rejectAll(error);
      },
    });
  }

  get isRunning(): boolean {
    return this.transport.isRunning;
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
    if (this.transport.isStarted) {
      if (this.capabilities) {
        return this.capabilities;
      }
      throw new Error('ACP client is already starting.');
    }

    this.transport.start();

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

  terminate(options?: {
    force?: boolean;
    reason?: string;
  }): Promise<ProcessTerminationResult> {
    return this.transport.terminate({
      force: options?.force,
      reason: options?.reason ?? 'ACP client terminated.',
    });
  }

  async dispose(): Promise<void> {
    await this.transport.dispose('ACP client disposed.');
  }

  private request<T>(method: string, params?: unknown): Promise<T> {
    if (!this.transport.isRunning) {
      return Promise.reject(new Error('ACP client is not running.'));
    }

    const id = this.nextId++;
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params === undefined ? {} : { params }),
    };

    const promise = this.pending.track(
      id,
      `ACP request "${method}"`,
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

  private notify(method: string, params?: unknown): Promise<void> {
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params === undefined ? {} : { params }),
    };

    return this.transport.send(payload);
  }

  private handleMessage(message: Record<string, unknown>): void {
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
      const response = message as unknown as JsonRpcResponse;
      if (response.error) {
        this.pending.reject(
          msgId,
          new Error(`ACP error (${response.error.code}): ${response.error.message}`),
        );
        return;
      }

      this.pending.resolve(msgId, response.result);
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
    this.transport.trySend({ jsonrpc: '2.0', id, result });
  }

  private writeErrorResponse(
    id: string | number,
    code: number,
    message: string,
  ): void {
    this.transport.trySend({ jsonrpc: '2.0', id, error: { code, message } });
  }

  private rejectAll(error: Error): void {
    this.pending.rejectAll(error);
  }
}
