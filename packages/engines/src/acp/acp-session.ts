import {
  EngineSession,
  type Engine,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import type { AcpClient } from './acp-client.js';
import type { AcpPromptContent } from './acp-types.js';

export interface AcpSessionConfig {
  supportsClose: boolean;
  models?: EngineModelOption[];
  currentModelId?: string;
  modes?: EngineModelOption[];
  currentModeId?: string;
  modeConfigId?: string;
  thinkingLevels?: EngineModelOption[];
  currentThinkingLevel?: string;
  thinkingConfigId?: string;
  commands?: SlashCommandOption[];
  replayEvents?: EngineEvent[];
  onClose?: () => void;
}

/**
 * An {@link EngineSession} backed by an {@link AcpClient}.
 */
export class AcpSession extends EngineSession {
  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly client: AcpClient,
    private readonly config: AcpSessionConfig,
  ) {
    super(id, cwd, engine);
    if (config.models?.length) {
      this.models.push(...config.models);
    }
    if (config.modes?.length) {
      this.modes.push(...config.modes);
    }
    if (config.thinkingLevels?.length) {
      this.thinkingLevels.push(...config.thinkingLevels);
    }
    if (config.commands?.length) {
      this.commands.push(...config.commands);
    }
    if (config.replayEvents?.length) {
      this.replayEvents.push(...config.replayEvents);
    }
    this.currentModelId = config.currentModelId;
    this.currentModeId = config.currentModeId;
    this.currentThinkingLevel = config.currentThinkingLevel;
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const prompt: AcpPromptContent[] = [];
    for (const img of options?.images ?? []) {
      prompt.push({
        type: 'image',
        mimeType: img.mimeType,
        data: img.data,
      });
    }
    for (const item of options?.media ?? []) {
      if (item.kind === 'image') {
        prompt.push({
          type: 'image',
          mimeType: item.mimeType,
          data: item.data,
        });
      } else if (item.kind === 'audio') {
        prompt.push({
          type: 'audio',
          mimeType: item.mimeType,
          data: item.data,
        });
      }
    }
    if (text || prompt.length === 0) {
      prompt.push({ type: 'text', text });
    }
    const result = (await this.client.prompt({
      sessionId: this.id,
      prompt,
    })) as Record<string, unknown> | undefined;
    if (result && typeof result === 'object' && result['usage']) {
      this.dispatchUpdate({
        sessionUpdate: 'usage_update',
        usage: result['usage'],
      });
    }
  }

  async abort(): Promise<void> {
    await this.client.cancel({ sessionId: this.id });
  }

  override async setModel(modelId: string): Promise<void> {
    await this.client.setConfigOption({
      sessionId: this.id,
      configId: 'model',
      value: modelId,
    });
    this.currentModelId = modelId;
  }

  override async setMode(modeId: string): Promise<void> {
    if (this.config.modeConfigId) {
      await this.client.setConfigOption({
        sessionId: this.id,
        configId: this.config.modeConfigId,
        value: modeId,
      });
    } else {
      await this.client.setMode({
        sessionId: this.id,
        modeId,
      });
    }
    this.currentModeId = modeId;
  }

  override async setThinkingLevel(level: string): Promise<void> {
    await this.client.setConfigOption({
      sessionId: this.id,
      configId: this.config.thinkingConfigId ?? 'thought_level',
      value: level,
    });
    this.currentThinkingLevel = level;
  }

  async close(): Promise<void> {
    try {
      if (this.config.supportsClose && this.client.isRunning) {
        await this.client.closeSession({ sessionId: this.id });
      }
    } finally {
      this.clearListeners();
      this.config.onClose?.();
    }
  }

  /** @internal */
  setCommands(commands: readonly SlashCommandOption[]): void {
    this.commands.splice(0, this.commands.length, ...commands);
  }

  /** @internal */
  dispatchUpdate(update: unknown): void {
    this.emit({
      type: 'session/update',
      sessionId: this.id,
      payload: update,
    });
  }
}
