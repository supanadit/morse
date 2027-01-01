import type {
  Engine,
  EngineAbortOptions,
  EngineEvent,
  EngineModelOption,
  EnginePromptOptions,
} from '@morse/core';
import type { StopSessionResponse } from '@morse/protocol';
import { asObject as asRecord, asString } from '../native/shared/json.js';
import { BaseEngineSession, collectPromptImages } from '../session.js';
import type { CodexAppServerClient } from './codex-client.js';

export class CodexAppServerSession extends BaseEngineSession {
  private activeTurnId?: string;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly client: CodexAppServerClient,
    config: {
      models?: EngineModelOption[];
      currentModelId?: string;
      thinkingLevels?: EngineModelOption[];
      currentThinkingLevel?: string;
      onEngineEvent?: (event: EngineEvent) => void;
      onClose?: () => void;
    },
  ) {
    super(id, cwd, engine, config);
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const input: Array<Record<string, unknown>> = [{ type: 'text', text }];
    for (const img of collectPromptImages(options)) {
      input.push({
        type: 'image',
        url: `data:${img.mimeType};base64,${img.data}`,
      });
    }

    await this.runPromptTurn(async () => {
      const result = await this.client.call('turn/start', {
        threadId: this.id,
        input,
        ...(this.currentModelId ? { model: this.currentModelId } : {}),
        ...(this.currentThinkingLevel && this.currentThinkingLevel !== 'off'
          ? { effort: this.currentThinkingLevel }
          : {}),
      });
      const turn = asRecord(result['turn']);
      const turnId = asString(turn?.['id']);
      if (turnId) this.activeTurnId = turnId;
    });
  }

  async abort(): Promise<void> {
    if (!this.activeTurnId) return;
    await this.client.call('turn/interrupt', {
      threadId: this.id,
      turnId: this.activeTurnId,
    });
  }

  override async stop(
    options?: EngineAbortOptions,
  ): Promise<StopSessionResponse> {
    const startedAt = Date.now();
    if (!this.activeTurnId) {
      return {
        status: 'idle',
        method: 'none',
        guaranteed: true,
        durationMs: Date.now() - startedAt,
      };
    }
    if (options?.force) {
      return {
        status: 'unconfirmed',
        method: 'none',
        guaranteed: false,
        durationMs: Date.now() - startedAt,
        message:
          'Session shares the codex app-server process and cannot be force-killed without affecting sibling sessions.',
      };
    }
    try {
      await this.client.call('turn/interrupt', {
        threadId: this.id,
        turnId: this.activeTurnId,
      });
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
            : 'Failed to interrupt Codex turn.',
      };
    }
  }

  override async setModel(modelId: string): Promise<void> {
    this.currentModelId = modelId;
  }

  override async setThinkingLevel(level: string): Promise<void> {
    this.currentThinkingLevel = level;
  }

  protected override async disposeResources(): Promise<void> {
    if (this.client.isRunning) {
      await this.client
        .call('thread/unsubscribe', { threadId: this.id })
        .catch(() => {});
    }
  }

  /** @internal */
  handleNotification(
    method: string,
    params: Record<string, unknown>,
    reply?: (result: Record<string, unknown>) => void,
  ): void {
    if (reply) {
      reply({ decision: 'decline' });
      return;
    }

    if (method === 'turn/started') {
      const turnId = asString(asRecord(params['turn'])?.['id']);
      if (turnId) this.activeTurnId = turnId;
      return;
    }

    if (method === 'turn/completed') {
      const turn = asRecord(params['turn']);
      const status = asString(turn?.['status']);
      this.activeTurnId = undefined;
      if (status && status !== 'completed' && status !== 'interrupted') {
        this.settlePrompt(new Error(`Codex turn ${status}`));
      } else {
        this.settlePrompt();
      }
      return;
    }

    if (method === 'item/agentMessage/delta') {
      const delta = asString(params['delta']);
      if (delta) {
        this.dispatchUpdate({
          sessionUpdate: 'agent_message_chunk',
          text: delta,
        });
      }
      return;
    }

    if (
      method === 'item/reasoning/summaryTextDelta' ||
      method === 'item/reasoning/textDelta'
    ) {
      const delta = asString(params['delta']);
      if (delta) {
        this.dispatchUpdate({
          sessionUpdate: 'agent_thought_chunk',
          text: delta,
        });
      }
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = asRecord(params['item']);
      const itemType = asString(item?.['type']);
      if (
        !item ||
        !itemType ||
        !['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch'].includes(
          itemType,
        )
      ) {
        return;
      }
      const toolCallId = asString(item['id']) ?? 'tool';
      if (method === 'item/started') {
        const title =
          asString(item['command']) ?? asString(item['tool']) ?? itemType;
        const kind =
          itemType === 'fileChange'
            ? 'edit'
            : itemType === 'commandExecution'
              ? 'execute'
              : undefined;
        const rawInput =
          itemType === 'fileChange'
            ? Array.isArray(item['changes'])
              ? { changes: item['changes'] }
              : undefined
            : itemType === 'commandExecution'
              ? asString(item['command'])
                ? { command: asString(item['command']) }
                : undefined
              : undefined;
        this.dispatchUpdate({
          sessionUpdate: 'tool_call',
          toolCallId,
          title,
          ...(kind ? { kind } : {}),
          ...(rawInput !== undefined ? { rawInput } : {}),
          status: 'in_progress',
        });
      } else {
        const rawStatus = asString(item['status']);
        const failed = rawStatus === 'failed' || rawStatus === 'declined';
        const output = asString(item['aggregatedOutput']);
        this.dispatchUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: failed ? 'failed' : 'completed',
          ...(output ? { content: [{ type: 'text', text: output }] } : {}),
        });
      }
    }
  }
}
