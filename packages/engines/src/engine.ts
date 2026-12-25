import {
  EngineCLI,
  type EngineEvent,
  type EngineInteractionHandler,
  type EngineSession,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import {
  enrichEngineModels,
  enrichEngineSessions,
  type EngineConfigLocations,
  type EngineNative,
  type EngineNativeContext,
} from './native/adapter.js';

export interface BaseEngineOptions {
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Abstract base class for concrete engine implementations in `@morse/engines`.
 *
 * Extends {@link EngineCLI} to retain CLI discovery metadata while requiring
 * transport base classes (`AcpEngine`, `RpcEngine`, `RestEngine`) to implement
 * the core lifecycle and session methods, and automatically orchestrating
 * tiered fallback/enrichment against an optional {@link EngineNative} adapter.
 */
export abstract class BaseEngine extends EngineCLI {
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  protected interactionHandler?: EngineInteractionHandler;
  protected readonly native?: EngineNative;

  constructor(
    protected readonly options: BaseEngineOptions = {},
    native?: EngineNative,
  ) {
    super();
    this.native = native;
    if (native) {
      this.bindNativeHooks(native);
    }
  }

  protected get executableCommand(): string {
    return this.options.executablePath ?? this.command;
  }

  protected get executableEnv(): NodeJS.ProcessEnv | undefined {
    const baseEnv = this.options.env ?? process.env;
    return this.buildEnv(baseEnv) ?? this.options.env;
  }

  /**
   * Returns normalized config and data directories from the attached native
   * adapter, or empty lists when no native adapter is registered.
   */
  getNativeConfigDirs(): EngineConfigLocations {
    return (
      this.native?.resolveConfigDirs(this.executableEnv ?? process.env) ?? {
        configDirs: [],
        dataDirs: [],
      }
    );
  }

  override setInteractionHandler(
    handler: EngineInteractionHandler | undefined,
  ): void {
    this.interactionHandler = handler;
  }

  override onEvent(handler: (event: EngineEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  protected emitEvent(event: EngineEvent): void {
    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }

  protected buildEnv(
    _baseEnv: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv | undefined {
    return undefined;
  }

  protected nativeContext(): EngineNativeContext {
    return {
      command: this.executableCommand,
      env: this.executableEnv ?? process.env,
    };
  }

  /**
   * Enriches a session's model list with native metadata (or falls back to the
   * native catalog when the transport reported no models).
   */
  protected enrichSessionModels(session: EngineSession): void {
    enrichEngineModels(
      session.models,
      this.native,
      this.executableEnv ?? process.env,
    );
    if (!session.currentModelId && session.models.length > 0) {
      session.currentModelId = session.models[0]?.id;
    }
  }

  /**
   * Enriches a transport session listing with native parent/fork/subagent
   * lineage when available.
   */
  protected async enrichSessionSummaries(
    sessions: EngineSessionSummary[],
  ): Promise<EngineSessionSummary[]> {
    if (!this.native?.readSessionLineage) {
      return sessions;
    }
    const lineage = await this.native.readSessionLineage();
    return enrichEngineSessions(sessions, lineage);
  }

  private bindNativeHooks(native: EngineNative): void {
    if (native.listSessions && !this.listNativeSessions) {
      this.listNativeSessions = async (options) => {
        const sessions = await native.listSessions!(
          options,
          this.executableEnv ?? process.env,
        );
        if (sessions === undefined) {
          return undefined;
        }
        return this.enrichSessionSummaries(sessions);
      };
    }
    if (native.readHistory && !this.readHistory) {
      this.readHistory = (sessionId, options) =>
        native.readHistory!(sessionId, options);
    }
    if (native.getQuota && !this.getQuota) {
      this.getQuota = () => native.getQuota!(this.nativeContext());
    }
    if (native.compactSession && !this.compactSession) {
      this.compactSession = (sessionId, cwd, options) =>
        native.compactSession!(this.nativeContext(), sessionId, cwd, options);
    }
    if (native.revertSession && !this.revertSession) {
      this.revertSession = (sessionId, messageId, cwd) =>
        native.revertSession!(
          this.nativeContext(),
          sessionId,
          messageId,
          cwd,
        );
    }
  }

  abstract override start(): Promise<void>;
  abstract override stop(): Promise<void>;
  abstract override createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession>;
  abstract override loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession>;
  abstract override listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]>;
}
