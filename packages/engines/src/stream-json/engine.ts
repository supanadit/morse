import { randomUUID } from 'node:crypto';
import type {
  EngineModelOption,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import type { EngineNative } from '../native/adapter.js';
import { StreamJsonClient } from './client.js';
import { StreamJsonSession } from './session.js';

export type StreamJsonEngineOptions = BaseEngineOptions;

/**
 * Abstract base class for CLIs communicating via bidirectional NDJSON
 * `stream-json` over stdio (such as Claude Code).
 */
export abstract class StreamJsonEngine extends BaseEngine {
  private readonly sessions = new Map<string, StreamJsonSession>();

  constructor(options: StreamJsonEngineOptions = {}, native?: EngineNative) {
    super(options, native);
  }

  protected get defaultModels(): EngineModelOption[] {
    return [];
  }

  protected get defaultModes(): EngineModelOption[] {
    return [];
  }

  protected get defaultThinkingLevels(): EngineModelOption[] {
    return [];
  }

  protected abstract buildStreamArgs(params: {
    sessionId: string;
    resume: boolean;
    fork: boolean;
    modelId?: string;
    modeId?: string;
    thinkingLevel?: string;
  }): string[];

  override async start(): Promise<void> {}

  override async stop(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((session) => session.close()));
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const sessionId = options.sessionId ?? randomUUID();
    return this.trackSession(sessionId, options.cwd, {
      resume: false,
      fork: false,
    });
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    return this.trackSession(sessionId, cwd, { resume: true, fork: false });
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    if (!this.native?.listSessions) {
      return [];
    }
    const sessions =
      (await this.native.listSessions(
        options,
        this.executableEnv ?? process.env,
      )) ?? [];
    return this.enrichSessionSummaries(sessions);
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    _options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const forkedId = randomUUID();
    return this.trackSession(forkedId, cwd, {
      resume: true,
      fork: true,
      sourceSessionId: sessionId,
    });
  }

  private trackSession(
    sessionId: string,
    cwd: string,
    init: { resume: boolean; fork: boolean; sourceSessionId?: string },
  ): StreamJsonSession {
    const models = this.defaultModels.map((m) => ({ ...m }));
    const modes = this.defaultModes.map((m) => ({ ...m }));
    const thinkingLevels = this.defaultThinkingLevels.map((t) => ({ ...t }));

    const session = new StreamJsonSession(
      sessionId,
      cwd,
      this,
      {
        spawnClient: (params) => {
          const targetId =
            params.fork && init.sourceSessionId
              ? init.sourceSessionId
              : params.sessionId;
          const args = this.buildStreamArgs({
            ...params,
            sessionId: targetId,
          });
          return new StreamJsonClient({
            command: this.executableCommand,
            args,
            cwd: params.cwd,
            env: this.executableEnv,
          });
        },
        onEngineEvent: (event) => this.emitEvent(event),
        onClose: () => {
          this.sessions.delete(sessionId);
        },
      },
      {
        resume: init.resume,
        fork: init.fork,
        models,
        currentModelId: models[0]?.id,
        modes,
        currentModeId: modes[0]?.id,
        thinkingLevels,
      },
    );

    this.enrichSessionModels(session);
    this.sessions.set(sessionId, session);
    return session;
  }
}
