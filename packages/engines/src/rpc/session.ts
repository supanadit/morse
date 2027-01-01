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
import {
  asFiniteNumber as asNumber,
  asObject as asRecord,
  asString,
} from '../native/shared/json.js';
import { BaseEngineSession, collectPromptImages } from '../session.js';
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
export class RpcSession extends BaseEngineSession {
  override readonly isolatedProcess = true;
  private readonly unsubscribeEvent: () => void;
  private readonly unsubscribeExit: () => void;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    readonly client: RpcClient,
    config: RpcSessionConfig = {},
  ) {
    super(id, cwd, engine, config);

    this.unsubscribeEvent = client.onEvent((record) =>
      this.handleRpcEvent(record),
    );
    this.unsubscribeExit = client.onExit((error) => {
      this.settlePrompt(error);
    });
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const images: RpcImage[] = collectPromptImages(options).map((img) => ({
      type: 'image',
      mimeType: img.mimeType,
      data: img.data,
    }));

    await this.runPromptTurn(() =>
      this.client
        .request({
          type: 'prompt',
          message: text,
          ...(images.length > 0 ? { images } : {}),
        })
        .then(() => undefined),
    );
  }

  async abort(): Promise<void> {
    await this.client.request({ type: 'abort' });
  }

  override async stop(
    options?: EngineAbortOptions,
  ): Promise<StopSessionResponse> {
    const startedAt = Date.now();
    if (options?.force) {
      await this.client.terminate({ force: true });
      this.settlePrompt();
      return {
        status: 'forced',
        method: 'kill',
        guaranteed: true,
        durationMs: Date.now() - startedAt,
      };
    }
    try {
      await this.client.request({ type: 'abort' });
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
          error instanceof Error ? error.message : 'Failed to abort RPC turn.',
      };
    }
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

  protected override async disposeResources(): Promise<void> {
    this.unsubscribeEvent();
    this.unsubscribeExit();
    await this.client.dispose();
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
        this.settlePrompt();
        return;
      }

      default:
        return;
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
