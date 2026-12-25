import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import type { EngineNative } from '../native/adapter.js';
import { RestClient } from './client.js';
import type { RestSession } from './session.js';
import type { RestConnection, RestSseEvent } from './types.js';

export interface RestEngineOptions extends BaseEngineOptions {
  /** Connect to an existing server instead of spawning a managed process. */
  url?: string;
  /** Optional Basic/Bearer secret used to authenticate with the REST server. */
  password?: string;
  /** Startup timeout when spawning a managed local server. */
  startupTimeoutMs?: number;
}

/**
 * Abstract base class for engines communicating over HTTP REST + SSE.
 */
export abstract class RestEngine extends BaseEngine {
  protected client?: RestClient;
  protected connection?: RestConnection;
  protected readonly sessions = new Map<string, RestSession>();
  protected readonly restOptions: RestEngineOptions;

  constructor(options: RestEngineOptions = {}, native?: EngineNative) {
    super(options, native);
    this.restOptions = options;
  }

  protected abstract connect(): Promise<RestConnection>;
  protected abstract get eventStreamPath(): string;
  protected abstract handleRestEvent(event: RestSseEvent): void;

  override async start(): Promise<void> {
    if (this.client && this.connection) {
      return;
    }

    const connection = await this.connect();
    const client = new RestClient({
      baseUrl: connection.baseUrl,
      apiPrefix: connection.apiPrefix,
      headers: connection.headers,
    });

    try {
      await client.connectEventStream(
        this.eventStreamPath,
        (event) => this.handleRestEvent(event),
        (error) => {
          for (const session of this.sessions.values()) {
            session.settlePrompt(error);
          }
        },
      );
    } catch (error) {
      await connection.close().catch(() => {});
      throw error;
    }

    this.connection = connection;
    this.client = client;
  }

  override async stop(): Promise<void> {
    this.client?.closeEventStream();
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((session) => session.close()));

    const conn = this.connection;
    this.connection = undefined;
    this.client = undefined;
    await conn?.close();
  }

  protected requireClient(): RestClient {
    if (!this.client) {
      throw new Error(`${this.name} REST engine is not started.`);
    }
    return this.client;
  }
}
