import { pathToFileURL } from 'node:url';
import type {
  Engine,
  EngineEvent,
  EngineModelOption,
  EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import { BaseEngineSession } from '../session.js';
import type { AcpClient } from './client.js';
import type { AcpPromptContent } from './types.js';

export interface AcpSessionConfig {
  supportsClose: boolean;
  supportsEmbeddedContext?: boolean;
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
export class AcpSession extends BaseEngineSession {
  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly client: AcpClient,
    private readonly config: AcpSessionConfig,
  ) {
    super(id, cwd, engine, config);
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
    if (this.config.supportsEmbeddedContext && options?.mentions?.length) {
      for (const mention of options.mentions) {
        const rangeLabel =
          mention.startLine !== undefined
            ? mention.endLine !== undefined &&
              mention.endLine !== mention.startLine
              ? `lines ${mention.startLine}-${mention.endLine}`
              : `line ${mention.startLine}`
            : undefined;
        const description =
          mention.kind === 'dir'
            ? 'Workspace directory'
            : rangeLabel
              ? `Workspace file (${rangeLabel})`
              : undefined;
        prompt.push({
          type: 'resource_link',
          uri: pathToFileURL(mention.absolutePath).href,
          name: mention.path,
          ...(description ? { description } : {}),
          ...(mention.mimeType ? { mimeType: mention.mimeType } : {}),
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

  protected override async disposeResources(): Promise<void> {
    if (this.config.supportsClose && this.client.isRunning) {
      await this.client.closeSession({ sessionId: this.id });
    }
  }

  /** @internal */
  setCommands(commands: readonly SlashCommandOption[]): void {
    this.commands.splice(0, this.commands.length, ...commands);
  }
}
