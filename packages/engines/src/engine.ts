import {
  Engine,
  ListenerSet,
  type EngineEvent,
  type EngineInteractionHandler,
  type EngineSession,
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
 * Extends {@link Engine} and automatically orchestrates tiered fallback and
 * enrichment against an optional {@link EngineNative} adapter for transport
 * base classes (`AcpEngine`, `RpcEngine`, `RestEngine`, `StreamJsonEngine`).
 */
export abstract class BaseEngine extends Engine {
  override readonly knownDirectories: string[] = [];
  private readonly listeners = new ListenerSet<EngineEvent>();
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
    return this.listeners.add(handler);
  }

  protected emitEvent(event: EngineEvent): void {
    this.listeners.emit(event);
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
    const lineage = await this.native.readSessionLineage(
      this.executableEnv ?? process.env,
    );
    return enrichEngineSessions(sessions, lineage);
  }

  private bindNativeHooks(native: EngineNative): void {
    const env = () => this.executableEnv ?? process.env;
    if (native.listSessions && !this.listNativeSessions) {
      this.listNativeSessions = async (options) => {
        const sessions = await native.listSessions!(options, env());
        if (sessions === undefined) {
          return undefined;
        }
        return this.enrichSessionSummaries(sessions);
      };
    }
    if (native.readHistory && !this.readHistory) {
      this.readHistory = (sessionId, options) =>
        native.readHistory!(sessionId, options, env());
    }
    if (native.listBackgroundTasks && !this.listBackgroundTasks) {
      this.listBackgroundTasks = (sessionId, options) =>
        native.listBackgroundTasks!(this.nativeContext(), sessionId, options);
    }
    if (native.watchBackgroundTasks && !this.watchBackgroundTasks) {
      this.watchBackgroundTasks = (sessionId, onChange) =>
        native.watchBackgroundTasks!(
          this.nativeContext(),
          sessionId,
          onChange,
        );
    }
    if (native.stopBackgroundTask && !this.stopBackgroundTask) {
      this.stopBackgroundTask = (sessionId, taskId, options) =>
        native.stopBackgroundTask!(
          this.nativeContext(),
          sessionId,
          taskId,
          options,
        );
    }
    if (native.getQuota && !this.getQuota) {
      this.getQuota = () => native.getQuota!(this.nativeContext());
    }
    if (native.compactSession && !this.compactSession) {
      this.compactSession = (sessionId, cwd, options) =>
        native.compactSession!(this.nativeContext(), sessionId, cwd, options);
    }
    if (native.readCompactionSummary && !this.readCompactionSummary) {
      this.readCompactionSummary = (sessionId, replyText) =>
        native.readCompactionSummary!(
          this.nativeContext(),
          sessionId,
          replyText,
        );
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
    if (native.getTuiActions && !this.getTuiActions) {
      this.getTuiActions = () => native.getTuiActions!(this.nativeContext());
    }
  }
}
