import {
  EngineSession,
  type Engine,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptOptions,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import { StreamJsonClient } from './client.js';
import type {
  StreamJsonRecord,
  StreamJsonUserContentBlock,
  StreamJsonUserMessage,
} from './types.js';

export interface StreamJsonSessionCallbacks {
  spawnClient: (params: {
    sessionId: string;
    cwd: string;
    resume: boolean;
    fork: boolean;
    modelId?: string;
    modeId?: string;
    thinkingLevel?: string;
  }) => StreamJsonClient;
  onSessionIdResolved?: (previousId: string, nextId: string) => void;
  onEngineEvent?: (event: EngineEvent) => void;
  onClose?: () => void;
}

export interface StreamJsonSessionConfig {
  resume?: boolean;
  fork?: boolean;
  models?: EngineModelOption[];
  currentModelId?: string;
  modes?: EngineModelOption[];
  currentModeId?: string;
  thinkingLevels?: EngineModelOption[];
  currentThinkingLevel?: string;
  commands?: SlashCommandOption[];
}

/**
 * An {@link EngineSession} backed by a persistent bidirectional
 * `--input-format stream-json --output-format stream-json` process.
 */
export class StreamJsonSession extends EngineSession {
  private client?: StreamJsonClient;
  private unsubscribeRecord?: () => void;
  private unsubscribeExit?: () => void;
  private resumeExisting: boolean;
  private forkNext: boolean;
  private activeSessionId: string;
  private sawDeltaInTurn = false;
  private activePromptWaiter?: {
    resolve: () => void;
    reject: (error: Error) => void;
  };
  private closed = false;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly callbacks: StreamJsonSessionCallbacks,
    config: StreamJsonSessionConfig = {},
  ) {
    super(id, cwd, engine);
    this.activeSessionId = id;
    this.resumeExisting = Boolean(config.resume);
    this.forkNext = Boolean(config.fork);
    if (config.models?.length) this.models.push(...config.models);
    if (config.modes?.length) this.modes.push(...config.modes);
    if (config.thinkingLevels?.length) {
      this.thinkingLevels.push(...config.thinkingLevels);
    }
    if (config.commands?.length) this.commands.push(...config.commands);
    this.currentModelId = config.currentModelId;
    this.currentModeId = config.currentModeId;
    this.currentThinkingLevel = config.currentThinkingLevel;
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const client = this.ensureClient();
    const content: StreamJsonUserContentBlock[] = [];
    for (const img of options?.images ?? []) {
      content.push({
        type: 'image',
        source: {
          type: 'base64',
          media_type: img.mimeType,
          data: img.data,
        },
      });
    }
    for (const item of options?.media ?? []) {
      if (item.kind === 'image') {
        content.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: item.mimeType,
            data: item.data,
          },
        });
      }
    }
    if (text || content.length === 0) {
      content.push({ type: 'text', text });
    }

    const message: StreamJsonUserMessage = {
      type: 'user',
      message: {
        role: 'user',
        content:
          content.length === 1 && content[0]?.type === 'text'
            ? content[0].text
            : content,
      },
    };

    this.sawDeltaInTurn = false;
    const done = new Promise<void>((resolve, reject) => {
      this.activePromptWaiter = { resolve, reject };
    });

    try {
      await client.send(message);
    } catch (error) {
      this.activePromptWaiter = undefined;
      throw error;
    }

    await done;
  }

  async abort(): Promise<void> {
    this.client?.interrupt();
    this.settlePrompt();
  }

  override async setModel(modelId: string): Promise<void> {
    this.currentModelId = modelId;
    await this.resetClientForConfigChange();
  }

  override async setMode(modeId: string): Promise<void> {
    this.currentModeId = modeId;
    await this.resetClientForConfigChange();
  }

  override async setThinkingLevel(level: string): Promise<void> {
    this.currentThinkingLevel = level;
    await this.resetClientForConfigChange();
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.settlePrompt();
    await this.disposeClient();
    this.clearListeners();
    this.callbacks.onClose?.();
  }

  private ensureClient(): StreamJsonClient {
    if (this.client?.isRunning) {
      return this.client;
    }
    const client = this.callbacks.spawnClient({
      sessionId: this.activeSessionId,
      cwd: this.cwd,
      resume: this.resumeExisting,
      fork: this.forkNext,
      modelId: this.currentModelId,
      modeId: this.currentModeId,
      thinkingLevel: this.currentThinkingLevel,
    });
    this.forkNext = false;
    this.resumeExisting = true;
    this.unsubscribeRecord = client.onRecord((record) =>
      this.handleRecord(record),
    );
    this.unsubscribeExit = client.onExit((error) => {
      this.settlePrompt(error);
    });
    client.start();
    this.client = client;
    return client;
  }

  private async resetClientForConfigChange(): Promise<void> {
    if (this.client?.isRunning) {
      await this.disposeClient();
    }
  }

  private async disposeClient(): Promise<void> {
    this.unsubscribeRecord?.();
    this.unsubscribeRecord = undefined;
    this.unsubscribeExit?.();
    this.unsubscribeExit = undefined;
    const current = this.client;
    this.client = undefined;
    await current?.dispose();
  }

  private handleRecord(record: StreamJsonRecord): void {
    const resolvedId = asString(record.session_id);
    if (resolvedId && resolvedId !== this.activeSessionId) {
      const prev = this.activeSessionId;
      this.activeSessionId = resolvedId;
      this.callbacks.onSessionIdResolved?.(prev, resolvedId);
    }

    switch (record.type) {
      case 'system': {
        if (record.subtype === 'init') {
          const model = asString(record['model']);
          if (model && !this.currentModelId) {
            this.currentModelId = model;
          }
          const rawCommands = Array.isArray(record['slash_commands'])
            ? record['slash_commands']
            : [];
          const commands: SlashCommandOption[] = rawCommands
            .filter((c): c is string => typeof c === 'string' && c.trim().length > 0)
            .map((name) => ({ name: name.trim().replace(/^\//, '') }));
          if (commands.length > 0) {
            this.commands.splice(0, this.commands.length, ...commands);
            this.dispatchUpdate({
              sessionUpdate: 'available_commands_update',
              availableCommands: commands,
            });
          }
        }
        return;
      }

      case 'stream_event': {
        const event = asRecord(record['event']);
        if (event?.['type'] !== 'content_block_delta') return;
        const delta = asRecord(event['delta']);
        if (
          delta?.['type'] === 'text_delta' &&
          typeof delta['text'] === 'string'
        ) {
          this.sawDeltaInTurn = true;
          this.dispatchUpdate({
            sessionUpdate: 'agent_message_chunk',
            text: delta['text'],
          });
        } else if (
          delta?.['type'] === 'thinking_delta' &&
          typeof delta['thinking'] === 'string'
        ) {
          this.sawDeltaInTurn = true;
          this.dispatchUpdate({
            sessionUpdate: 'agent_thought_chunk',
            text: delta['thinking'],
          });
        }
        return;
      }

      case 'assistant': {
        const message = asRecord(record['message']);
        const content = Array.isArray(message?.['content'])
          ? message['content']
          : [];
        for (const block of content) {
          const rec = asRecord(block);
          if (!rec) continue;
          const btype = asString(rec['type']);
          if (btype === 'tool_use') {
            const toolCallId = asString(rec['id']) ?? 'tool';
            const title = asString(rec['name']) ?? 'Tool';
            this.dispatchUpdate({
              sessionUpdate: 'tool_call',
              toolCallId,
              title,
              ...(rec['input'] !== undefined ? { rawInput: rec['input'] } : {}),
              status: 'in_progress',
            });
          } else if (
            btype === 'text' &&
            !this.sawDeltaInTurn &&
            typeof rec['text'] === 'string' &&
            rec['text']
          ) {
            this.dispatchUpdate({
              sessionUpdate: 'agent_message_chunk',
              text: rec['text'],
            });
          } else if (
            btype === 'thinking' &&
            !this.sawDeltaInTurn &&
            typeof rec['thinking'] === 'string' &&
            rec['thinking']
          ) {
            this.dispatchUpdate({
              sessionUpdate: 'agent_thought_chunk',
              text: rec['thinking'],
            });
          }
        }
        const usage = normalizeClaudeUsage(message?.['usage']);
        if (usage) {
          this.dispatchUpdate({ sessionUpdate: 'usage_update', usage });
        }
        return;
      }

      case 'user': {
        const message = asRecord(record['message']);
        const content = Array.isArray(message?.['content'])
          ? message['content']
          : [];
        for (const block of content) {
          const rec = asRecord(block);
          if (rec?.['type'] !== 'tool_result') continue;
          const toolCallId = asString(rec['tool_use_id']);
          if (!toolCallId) continue;
          const output = extractContentText(rec['content']);
          this.dispatchUpdate({
            sessionUpdate: 'tool_call_update',
            toolCallId,
            status: rec['is_error'] === true ? 'failed' : 'completed',
            ...(output ? { content: [{ type: 'text', text: output }] } : {}),
          });
        }
        return;
      }

      case 'result': {
        const usage = normalizeClaudeUsage(
          record['usage'],
          asNumber(record['total_cost_usd']),
        );
        if (usage) {
          this.dispatchUpdate({ sessionUpdate: 'usage_update', usage });
        }
        if (record['is_error'] === true) {
          const msg =
            asString(record['result']) ?? 'Claude stream-json turn failed';
          this.settlePrompt(new Error(msg));
        } else {
          this.settlePrompt();
        }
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
    this.callbacks.onEngineEvent?.(event);
  }

  private settlePrompt(error?: Error): void {
    const waiter = this.activePromptWaiter;
    if (!waiter) return;
    this.activePromptWaiter = undefined;
    if (error) waiter.reject(error);
    else waiter.resolve();
  }
}

function normalizeClaudeUsage(
  raw: unknown,
  cost?: number,
): Record<string, number> | undefined {
  const obj = asRecord(raw);
  const input = asNumber(obj?.['input_tokens']);
  const output = asNumber(obj?.['output_tokens']);
  const cacheRead = asNumber(obj?.['cache_read_input_tokens']);
  const cacheWrite = asNumber(obj?.['cache_creation_input_tokens']);
  if (
    input === undefined &&
    output === undefined &&
    cost === undefined
  ) {
    return undefined;
  }
  return {
    ...(input !== undefined ? { inputTokens: input } : {}),
    ...(output !== undefined ? { outputTokens: output } : {}),
    ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
    ...(cost !== undefined ? { cost } : {}),
  };
}

function extractContentText(content: unknown): string | undefined {
  if (typeof content === 'string') {
    return content.trim() || undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (rec?.['type'] === 'text' && typeof rec['text'] === 'string') {
      parts.push(rec['text']);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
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
