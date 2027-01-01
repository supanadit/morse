import type {
  Engine,
  EngineAbortOptions,
  EngineEvent,
  EngineModelOption,
  EnginePromptOptions,
} from '@morse/core';
import type {
  SlashCommandOption,
  StopSessionResponse,
} from '@morse/protocol';
import { BaseEngineSession } from '../session.js';

export interface RestSessionCallbacks {
  sendPrompt: (
    sessionId: string,
    text: string,
    options?: EnginePromptOptions,
  ) => Promise<void>;
  abort: (sessionId: string) => Promise<void>;
  setModel?: (sessionId: string, modelId: string) => Promise<void>;
  setMode?: (sessionId: string, modeId: string) => Promise<void>;
  onEngineEvent?: (event: EngineEvent) => void;
  onClose?: () => void;
}

export interface RestSessionConfig {
  models?: EngineModelOption[];
  currentModelId?: string;
  modes?: EngineModelOption[];
  currentModeId?: string;
  commands?: SlashCommandOption[];
}

/**
 * An {@link EngineSession} backed by an HTTP REST + SSE transport.
 */
export class RestSession extends BaseEngineSession {
  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly callbacks: RestSessionCallbacks,
    config: RestSessionConfig = {},
  ) {
    super(id, cwd, engine, {
      ...config,
      onEngineEvent: callbacks.onEngineEvent,
      onClose: callbacks.onClose,
    });
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    await this.runPromptTurn(() =>
      this.callbacks.sendPrompt(this.id, text, options),
    );
  }

  async abort(): Promise<void> {
    await this.callbacks.abort(this.id);
    this.settlePrompt();
  }

  override async stop(
    _options?: EngineAbortOptions,
  ): Promise<StopSessionResponse> {
    const startedAt = Date.now();
    try {
      await this.callbacks.abort(this.id);
      this.settlePrompt();
      return {
        status: 'stopped',
        method: 'protocol',
        guaranteed: true,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        status: 'unconfirmed',
        method: 'protocol',
        guaranteed: false,
        durationMs: Date.now() - startedAt,
        message:
          error instanceof Error
            ? error.message
            : 'Failed to cancel REST session.',
      };
    }
  }

  override async setModel(modelId: string): Promise<void> {
    if (this.callbacks.setModel) {
      await this.callbacks.setModel(this.id, modelId);
    }
    this.currentModelId = modelId;
  }

  override async setMode(modeId: string): Promise<void> {
    if (this.callbacks.setMode) {
      await this.callbacks.setMode(this.id, modeId);
    }
    this.currentModeId = modeId;
  }
}
