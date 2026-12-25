import {
  EngineSession,
  type Engine,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import type { RpcClient } from './client.js';
import type { RpcEventRecord, RpcImage } from './types.js';

export interface RpcSessionConfig {
  models?: EngineModelOption[];
  currentModelId?: string;
  thinkingLevels?: EngineModelOption[];
  currentThinkingLevel?: string;
  commands?: SlashCommandOption[];
  onEngineEvent?: (event: EngineEvent) => void;
  onClose?: () => void;
}

/**
 * An {@link EngineSession} backed by a JSONL stdio {@link RpcClient}.
 *
 * Normalizes Pi-family RPC events (`message_update`, `tool_execution_*`,
 * `message_end`) into the same `session/update` {@link EngineEvent} shape
 * consumed by hosts across all transports.
 */
export class RpcSession extends EngineSession {
  private readonly unsubscribeEvent: () => void;
  private readonly unsubscribeExit: () => void;
  private activePromptWaiter?: {
    resolve: () => void;
    reject: (error: Error) => void;
  };
  private closed = false;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    readonly client: RpcClient,
    private readonly config: RpcSessionConfig = {},
  ) {
    super(id, cwd, engine);
    if (config.models?.length) {
      this.models.push(...config.models);
    }
    if (config.thinkingLevels?.length) {
      this.thinkingLevels.push(...config.thinkingLevels);
    }
    if (config.commands?.length) {
      this.commands.push(...config.commands);
    }
    this.currentModelId = config.currentModelId;
    this.currentThinkingLevel = config.currentThinkingLevel;

    this.unsubscribeEvent = client.onEvent((record) =>
      this.handleRpcEvent(record),
    );
    this.unsubscribeExit = client.onExit((error) => {
      this.settleActivePrompt(error);
    });
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const images: RpcImage[] = [];
    for (const img of options?.images ?? []) {
      images.push({
        type: 'image',
        mimeType: img.mimeType,
        data: img.data,
      });
    }
    for (const item of options?.media ?? []) {
      if (item.kind === 'image') {
        images.push({
          type: 'image',
          mimeType: item.mimeType,
          data: item.data,
        });
      }
    }

    const done = new Promise<void>((resolve, reject) => {
      this.activePromptWaiter = { resolve, reject };
    });

    try {
      await this.client.request({
        type: 'prompt',
        message: text,
        ...(images.length > 0 ? { images } : {}),
      });
    } catch (error) {
      this.activePromptWaiter = undefined;
      throw error;
    }

    await done;
  }

  async abort(): Promise<void> {
    await this.client.request({ type: 'abort' });
  }

  override async setModel(modelId: string): Promise<void> {
    const { provider, id } = splitModelRef(modelId, this.models);
    await this.client.request({
      type: 'set_model',
      provider,
      modelId: id,
    });
    this.currentModelId = modelId;
  }

  override async setThinkingLevel(level: string): Promise<void> {
    await this.client.request({
      type: 'set_thinking_level',
      level,
    });
    this.currentThinkingLevel = level;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.settleActivePrompt();
    this.unsubscribeEvent();
    this.unsubscribeExit();
    try {
      await this.client.dispose();
    } finally {
      this.clearListeners();
      this.config.onClose?.();
    }
  }

  private handleRpcEvent(record: RpcEventRecord): void {
    switch (record.type) {
      case 'message_update': {
        const sub = asRecord(record['assistantMessageEvent']);
        if (sub?.['type'] === 'text_delta' && typeof sub['delta'] === 'string') {
          this.dispatchUpdate({
            sessionUpdate: 'agent_message_chunk',
            text: sub['delta'],
          });
        } else if (
          sub?.['type'] === 'thinking_delta' &&
          typeof sub['delta'] === 'string'
        ) {
          this.dispatchUpdate({
            sessionUpdate: 'agent_thought_chunk',
            text: sub['delta'],
          });
        }
        const usage = normalizeRpcUsage(record['usage']);
        if (usage) {
          this.dispatchUpdate({ sessionUpdate: 'usage_update', usage });
        }
        return;
      }

      case 'message_end': {
        const message = asRecord(record['message']);
        const usage = normalizeRpcUsage(message?.['usage'] ?? record['usage']);
        if (usage) {
          this.dispatchUpdate({ sessionUpdate: 'usage_update', usage });
        }
        return;
      }

      case 'tool_execution_start': {
        const toolCallId =
          asString(record['toolCallId']) ?? asString(record['id']) ?? 'tool';
        const title = asString(record['toolName']) ?? asString(record['name']);
        this.dispatchUpdate({
          sessionUpdate: 'tool_call',
          toolCallId,
          ...(title ? { title } : {}),
          ...(record['args'] !== undefined ? { rawInput: record['args'] } : {}),
          status: 'in_progress',
        });
        return;
      }

      case 'tool_execution_update': {
        const toolCallId =
          asString(record['toolCallId']) ?? asString(record['id']) ?? 'tool';
        const output = extractRpcToolOutput(record['partialResult']);
        this.dispatchUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: 'in_progress',
          ...(output !== undefined
            ? { content: [{ type: 'text', text: output }] }
            : {}),
        });
        return;
      }

      case 'tool_execution_end': {
        const toolCallId =
          asString(record['toolCallId']) ?? asString(record['id']) ?? 'tool';
        const isError = record['isError'] === true;
        const output = extractRpcToolOutput(record['result']);
        this.dispatchUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: isError ? 'failed' : 'completed',
          ...(output !== undefined
            ? { content: [{ type: 'text', text: output }] }
            : {}),
        });
        return;
      }

      case 'agent_end': {
        this.settleActivePrompt();
        return;
      }

      default:
        return;
    }
  }

  private dispatchUpdate(update: Record<string, unknown>): void {
    const event: EngineEvent = {
      type: 'session/update',
      sessionId: this.id,
      payload: update,
    };
    this.emit(event);
    this.config.onEngineEvent?.(event);
  }

  private settleActivePrompt(error?: Error): void {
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

function splitModelRef(
  modelId: string,
  models: readonly EngineModelOption[],
): { provider: string; id: string } {
  const slash = modelId.indexOf('/');
  if (slash !== -1) {
    return {
      provider: modelId.slice(0, slash),
      id: modelId.slice(slash + 1),
    };
  }
  const known = models.find((m) => m.id === modelId);
  return {
    provider: known?.provider ?? '',
    id: modelId,
  };
}

function normalizeRpcUsage(raw: unknown): Record<string, number> | undefined {
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const input = asNumber(obj['input']);
  const output = asNumber(obj['output']);
  const cacheRead = asNumber(obj['cacheRead']);
  const cacheWrite = asNumber(obj['cacheWrite']);
  const totalTokens = asNumber(obj['totalTokens']);
  const costObj = asRecord(obj['cost']);
  const cost = asNumber(costObj?.['total']);

  if (
    input === undefined &&
    output === undefined &&
    totalTokens === undefined &&
    cost === undefined
  ) {
    return undefined;
  }

  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function extractRpcToolOutput(raw: unknown): string | undefined {
  if (typeof raw === 'string') return raw;
  const obj = asRecord(raw);
  if (!obj) return undefined;
  const content = obj['content'];
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      const rec = asRecord(item);
      if (rec?.['type'] === 'text' && typeof rec['text'] === 'string') {
        parts.push(rec['text']);
      }
    }
    if (parts.length > 0) return parts.join('\n');
  }
  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
