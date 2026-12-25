import {
  EngineSession,
  type Engine,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';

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
export class RestSession extends EngineSession {
  private activePromptWaiter?: {
    resolve: () => void;
    reject: (error: Error) => void;
  };
  private closed = false;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly callbacks: RestSessionCallbacks,
    config: RestSessionConfig = {},
  ) {
    super(id, cwd, engine);
    if (config.models?.length) {
      this.models.push(...config.models);
    }
    if (config.modes?.length) {
      this.modes.push(...config.modes);
    }
    if (config.commands?.length) {
      this.commands.push(...config.commands);
    }
    this.currentModelId = config.currentModelId;
    this.currentModeId = config.currentModeId;
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const done = new Promise<void>((resolve, reject) => {
      this.activePromptWaiter = { resolve, reject };
    });

    try {
      await this.callbacks.sendPrompt(this.id, text, options);
    } catch (error) {
      this.activePromptWaiter = undefined;
      throw error;
    }

    await done;
  }

  async abort(): Promise<void> {
    await this.callbacks.abort(this.id);
    this.settlePrompt();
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

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.settlePrompt();
    this.clearListeners();
    this.callbacks.onClose?.();
  }

  /** @internal */
  dispatchUpdate(update: Record<string, unknown>): void {
    const event: EngineEvent = {
      type: 'session/update',
      sessionId: this.id,
      payload: update,
    };
    this.emit(event);
    this.callbacks.onEngineEvent?.(event);
  }

  /** @internal */
  settlePrompt(error?: Error): void {
    const waiter = this.activePromptWaiter;
    if (!waiter) return;
    this.activePromptWaiter = undefined;
    if (error) {
      waiter.reject(error);
    } else {
      waiter.resolve();
    }
  }
}
