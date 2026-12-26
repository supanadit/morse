import {
  EngineSession,
  type Engine,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptImage,
  type EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';

export interface BaseEngineSessionInit {
  models?: readonly EngineModelOption[];
  currentModelId?: string;
  modes?: readonly EngineModelOption[];
  currentModeId?: string;
  thinkingLevels?: readonly EngineModelOption[];
  currentThinkingLevel?: string;
  commands?: readonly SlashCommandOption[];
  replayEvents?: readonly EngineEvent[];
  onEngineEvent?: (event: EngineEvent) => void;
  onClose?: () => void;
}

interface PromptWaiter {
  resolve: () => void;
  reject: (error: Error) => void;
}

/**
 * Shared base class for transport-backed {@link EngineSession} implementations
 * (`AcpSession`, `RpcSession`, `RestSession`, `StreamJsonSession`,
 * `CodexAppServerSession`).
 *
 * Centralizes metadata hydration, `session/update` dispatching, idempotent
 * teardown, and a guarded single-in-flight prompt waiter so concurrent
 * `prompt()` calls cannot silently strand earlier promises.
 */
export abstract class BaseEngineSession extends EngineSession {
  private readonly onEngineEventCallback?: (event: EngineEvent) => void;
  private readonly onCloseCallback?: () => void;
  private activePromptWaiter?: PromptWaiter;
  private closed = false;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    init: BaseEngineSessionInit = {},
  ) {
    super(id, cwd, engine);
    if (init.models?.length) {
      this.models.push(...init.models);
    }
    if (init.modes?.length) {
      this.modes.push(...init.modes);
    }
    if (init.thinkingLevels?.length) {
      this.thinkingLevels.push(...init.thinkingLevels);
    }
    if (init.commands?.length) {
      this.commands.push(...init.commands);
    }
    if (init.replayEvents?.length) {
      this.replayEvents.push(...init.replayEvents);
    }
    this.currentModelId = init.currentModelId;
    this.currentModeId = init.currentModeId;
    this.currentThinkingLevel = init.currentThinkingLevel;
    this.onEngineEventCallback = init.onEngineEvent;
    this.onCloseCallback = init.onClose;
  }

  protected get isClosed(): boolean {
    return this.closed;
  }

  /**
   * Disposes transport-specific resources during {@link close}.
   * Override in subclasses that own a subprocess, subscription, or remote handle.
   */
  protected async disposeResources(): Promise<void> {}

  override async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.settlePrompt();
    try {
      await this.disposeResources();
    } finally {
      this.clearListeners();
      this.onCloseCallback?.();
    }
  }

  /**
   * Runs a single prompt turn backed by an asynchronous completion event,
   * rejecting overlapping prompts instead of silently overwriting the waiter.
   */
  protected async runPromptTurn(send: () => Promise<void>): Promise<void> {
    if (this.closed) {
      throw new Error('Session is closed.');
    }
    if (this.activePromptWaiter) {
      throw new Error('A prompt is already in progress for this session.');
    }

    let waiter!: PromptWaiter;
    const done = new Promise<void>((resolve, reject) => {
      waiter = { resolve, reject };
      this.activePromptWaiter = waiter;
    });

    try {
      await send();
    } catch (error) {
      if (this.activePromptWaiter === waiter) {
        this.activePromptWaiter = undefined;
      }
      throw error;
    }

    await done;
  }

  /** @internal */
  dispatchUpdate(update: unknown): void {
    const event: EngineEvent = {
      type: 'session/update',
      sessionId: this.id,
      payload: update,
    };
    this.emit(event);
    this.onEngineEventCallback?.(event);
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

/**
 * Extracts all image attachments from {@link EnginePromptOptions} (combining
 * legacy `images` and `media` entries where `kind === 'image'`).
 */
export function collectPromptImages(
  options?: EnginePromptOptions,
): EnginePromptImage[] {
  const images: EnginePromptImage[] = [];
  for (const img of options?.images ?? []) {
    images.push({ mimeType: img.mimeType, data: img.data });
  }
  for (const item of options?.media ?? []) {
    if (item.kind === 'image') {
      images.push({ mimeType: item.mimeType, data: item.data });
    }
  }
  return images;
}
