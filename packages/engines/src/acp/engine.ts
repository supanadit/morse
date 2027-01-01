import type {
  EngineEvent,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import type { EngineNative } from '../native/adapter.js';
import { AcpClient } from './client.js';
import {
  extractAvailableCommands,
  extractCommandsFromEvents,
  extractModels,
  extractModes,
  extractThinkingLevels,
  parseElicitationRequest,
  parsePermissionRequest,
} from './parsers.js';
import { AcpSession } from './session.js';
import type {
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
} from './types.js';

export { extractAvailableCommands, extractModels, extractModes };

export type AcpEngineOptions = BaseEngineOptions;

/**
 * Base class for CLI engines communicating via the Agent Client Protocol (ACP).
 */
export abstract class AcpEngine extends BaseEngine {
  private client?: AcpClient;
  private unsubscribeUpdates?: () => void;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly isolatedClients = new Set<AcpClient>();
  private readonly sessionCommands = new Map<string, SlashCommandOption[]>();
  private readonly loadingReplays = new Map<string, EngineEvent[]>();
  protected readonly authMethodId?: string;
  /**
   * When true, each created/loaded session owns a dedicated ACP subprocess so
   * force-stopping one session terminates only its process group.
   */
  protected readonly isolateSessions: boolean = false;

  constructor(options: AcpEngineOptions = {}, native?: EngineNative) {
    super(options, native);
  }

  override async start(): Promise<void> {
    if (this.isolateSessions) {
      return;
    }
    await this.ensureSharedClient();
  }

  private async ensureSharedClient(): Promise<AcpClient> {
    if (this.client?.isRunning) {
      return this.client;
    }

    const client = await this.spawnAcpClient();
    this.unsubscribeUpdates = client.onNotification(
      'session/update',
      (params) => this.handleSessionUpdate(params as AcpSessionUpdateParams),
    );
    this.client = client;
    return client;
  }

  private async spawnAcpClient(): Promise<AcpClient> {
    const client = new AcpClient({
      command: this.executableCommand,
      args: this.args,
      env: this.executableEnv,
      onServerRequest: (method, params) =>
        this.handleServerRequest(method, params),
    });

    const initResult = await client.start({
      protocolVersion: 1,
      clientCapabilities: {
        elicitation: {
          form: {},
        },
      },
    });
    if (
      this.authMethodId &&
      initResult.authMethods?.some((m) => m.id === this.authMethodId)
    ) {
      try {
        await client.authenticate({ methodId: this.authMethodId });
      } catch (error) {
        await client.terminate({ force: false });
        throw error;
      }
    }
    return client;
  }

  override async stop(): Promise<void> {
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = undefined;

    await Promise.allSettled(
      [...this.sessions.values()].map((session) => session.close()),
    );
    this.sessions.clear();

    await Promise.allSettled(
      [...this.isolatedClients].map((client) =>
        client.terminate({ force: false }),
      ),
    );
    this.isolatedClients.clear();

    await this.client?.terminate({ force: false });
    this.client = undefined;
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const { client, unsubscribe, isolated } = await this.acquireSessionClient();
    try {
      const result = await client.newSession({
        cwd: options.cwd,
        ...(options.additionalDirectories
          ? { additionalDirectories: options.additionalDirectories }
          : {}),
      });

      return this.trackSession(
        result.sessionId,
        options.cwd,
        client,
        result,
        undefined,
        isolated,
        unsubscribe,
      );
    } catch (error) {
      if (isolated) {
        unsubscribe?.();
        this.isolatedClients.delete(client);
        await client.terminate({ force: false });
      }
      throw error;
    }
  }

  protected loadSessionMeta(
    _sessionId: string,
  ): Record<string, unknown> | undefined {
    return undefined;
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const { client, unsubscribe, isolated } = await this.acquireSessionClient();
    const replayBuffer: EngineEvent[] = [];
    this.loadingReplays.set(sessionId, replayBuffer);
    try {
      const meta = this.loadSessionMeta(sessionId);
      const result = await client.loadSession({
        sessionId,
        cwd,
        ...(meta ? { _meta: meta } : {}),
      });
      return this.trackSession(
        sessionId,
        cwd,
        client,
        result,
        replayBuffer,
        isolated,
        unsubscribe,
      );
    } catch (error) {
      if (isolated) {
        unsubscribe?.();
        this.isolatedClients.delete(client);
        await client.terminate({ force: false });
      }
      throw error;
    } finally {
      this.loadingReplays.delete(sessionId);
    }
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    let acpSessions: EngineSessionSummary[] | undefined;
    let acpError: unknown;

    try {
      const client = this.isolateSessions
        ? await this.ensureSharedClient()
        : this.requireClient();
      const all: EngineSessionSummary[] = [];
      const seenCursors = new Set<string>();
      let cursor: string | undefined;

      for (let page = 0; page < 50; page += 1) {
        const result = await client.listSessions({
          ...(options?.cwd ? { cwd: options.cwd } : {}),
          ...(cursor ? { cursor } : {}),
        });
        if (Array.isArray(result.sessions)) {
          all.push(...result.sessions);
        }
        const next = result.nextCursor;
        if (!next || seenCursors.has(next)) {
          break;
        }
        seenCursors.add(next);
        cursor = next;
      }
      acpSessions = all;
    } catch (error) {
      acpError = error;
    }

    let nativeSessions: EngineSessionSummary[] | undefined;
    if (this.native?.listSessions) {
      try {
        nativeSessions = await this.native.listSessions(
          options,
          this.executableEnv ?? process.env,
        );
      } catch {
        // Ignore native fallback failures when ACP succeeded.
      }
    }

    if (acpSessions === undefined) {
      if (nativeSessions !== undefined) {
        return this.enrichSessionSummaries(nativeSessions);
      }
      throw acpError;
    }

    if (nativeSessions && nativeSessions.length > 0) {
      const byId = new Map<string, EngineSessionSummary>();
      for (const s of acpSessions) {
        byId.set(s.sessionId, s);
      }
      for (const s of nativeSessions) {
        if (!byId.has(s.sessionId)) {
          byId.set(s.sessionId, s);
        }
      }
      return this.enrichSessionSummaries([...byId.values()]);
    }

    return this.enrichSessionSummaries(acpSessions);
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const client = this.isolateSessions
      ? await this.ensureSharedClient()
      : this.requireClient();
    const forked = await client.forkSession({
      sessionId,
      cwd,
      ...(options?.messageId ? { messageId: options.messageId } : {}),
    });
    return this.trackSession(forked.sessionId, cwd, client);
  }

  override async deleteSession(sessionId: string): Promise<void> {
    const client = this.isolateSessions
      ? await this.ensureSharedClient()
      : this.requireClient();
    await client.deleteSession({ sessionId });
    this.sessions.delete(sessionId);
  }

  private async acquireSessionClient(): Promise<{
    client: AcpClient;
    unsubscribe?: () => void;
    isolated: boolean;
  }> {
    if (!this.isolateSessions) {
      return { client: this.requireClient(), isolated: false };
    }
    const client = await this.spawnAcpClient();
    this.isolatedClients.add(client);
    const unsubscribe = client.onNotification('session/update', (params) =>
      this.handleSessionUpdate(params as AcpSessionUpdateParams),
    );
    return { client, unsubscribe, isolated: true };
  }

  private requireClient(): AcpClient {
    if (!this.client || !this.client.isRunning) {
      throw new Error(`${this.name} engine is not started.`);
    }
    return this.client;
  }

  private trackSession(
    sessionId: string,
    cwd: string,
    client: AcpClient,
    initResult?: AcpSessionNewResult | AcpSessionLoadResult,
    replayEvents?: EngineEvent[],
    isolated = false,
    unsubscribe?: () => void,
  ): AcpSession {
    const supportsClose = Boolean(
      client.initializeResult?.agentCapabilities?.sessionCapabilities?.close,
    );
    const supportsEmbeddedContext = Boolean(
      client.initializeResult?.agentCapabilities?.promptCapabilities
        ?.embeddedContext,
    );
    const { models, currentModelId } = extractModels(initResult);
    const { thinkingLevels, currentThinkingLevel, thinkingConfigId } =
      extractThinkingLevels(initResult);
    const { modes, currentModeId, modeConfigId } = extractModes(
      initResult,
      thinkingLevels,
    );
    const commands =
      this.sessionCommands.get(sessionId) ??
      extractCommandsFromEvents(replayEvents);
    const session = new AcpSession(sessionId, cwd, this, client, {
      supportsClose,
      supportsEmbeddedContext,
      isolatedProcess: isolated,
      models,
      currentModelId,
      modes,
      currentModeId,
      modeConfigId,
      thinkingLevels,
      currentThinkingLevel,
      thinkingConfigId,
      commands,
      replayEvents,
      onClose: () => {
        if (isolated) {
          unsubscribe?.();
          this.isolatedClients.delete(client);
        }
        this.sessions.delete(sessionId);
        this.sessionCommands.delete(sessionId);
      },
    });
    this.enrichSessionModels(session);
    this.sessions.set(sessionId, session);
    return session;
  }

  private handleSessionUpdate(params: AcpSessionUpdateParams | undefined): void {
    if (!params?.sessionId) {
      return;
    }

    const parsedCommands = extractAvailableCommands(params.update);
    if (parsedCommands) {
      this.sessionCommands.set(params.sessionId, parsedCommands);
    }

    const event: EngineEvent = {
      type: 'session/update',
      sessionId: params.sessionId,
      payload: params.update,
    };

    const replayBuffer = this.loadingReplays.get(params.sessionId);
    if (replayBuffer) {
      replayBuffer.push(event);
      return;
    }

    const session = this.sessions.get(params.sessionId);
    if (session && parsedCommands) {
      session.setCommands(parsedCommands);
    }
    session?.dispatchUpdate(params.update);

    this.emitEvent(event);
  }

  private async handleServerRequest(
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method === 'session/request_permission') {
      const parsed = parsePermissionRequest(params);
      if (!this.interactionHandler || parsed.options.length === 0) {
        return { outcome: { outcome: 'cancelled' } };
      }

      const resolution = await this.interactionHandler(parsed.request);
      if (resolution.action === 'select' && resolution.optionId) {
        return {
          outcome: { outcome: 'selected', optionId: resolution.optionId },
        };
      }
      return { outcome: { outcome: 'cancelled' } };
    }

    if (method === 'elicitation/create') {
      const parsed = parseElicitationRequest(params);
      if (!this.interactionHandler || !parsed) {
        return { action: 'cancel' };
      }

      const resolution = await this.interactionHandler(parsed);
      if (resolution.action === 'accept') {
        return { action: 'accept', content: resolution.content };
      }
      if (resolution.action === 'decline') {
        return { action: 'decline' };
      }
      return { action: 'cancel' };
    }

    return { outcome: { outcome: 'cancelled' } };
  }
}
