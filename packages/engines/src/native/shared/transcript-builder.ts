import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineSessionHistory,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
  SessionUsage,
} from '@morse/protocol';
import { summarizeText } from './transcript.js';

export interface TranscriptBuilderOptions {
  /** Mtime of the source transcript; drives the stale-streaming window. */
  mtimeMs: number;
  /** How long an unmatched tool call keeps a transcript "streaming". */
  streamingWindowMs: number;
}

export interface TranscriptMessageInit {
  id: string;
  createdAt: string;
}

export interface TranscriptUserInit extends TranscriptMessageInit {
  text: string;
  attachments?: PromptAttachment[];
}

export interface TranscriptSystemInit extends TranscriptMessageInit {
  text: string;
  systemKind: NonNullable<SessionMessage['systemKind']>;
}

export interface TranscriptCompactionInit extends TranscriptMessageInit {
  text: string;
  tokensBefore?: number;
}

const USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'reasoningTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'cost',
] as const;

function hasObservedUsage(usage: TranscriptUsageInput): boolean {
  return USAGE_KEYS.some((key) => usage[key] !== undefined);
}

export interface TranscriptUsageInput {
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cost?: number;
  contextTokens?: number;
  contextWindow?: number;
  outputLimit?: number;
}

/**
 * Accumulates one engine transcript (messages, ordered trace steps, tool-call
 * pairing, usage totals, background tasks) and projects it into
 * {@link EngineSessionHistory}.
 *
 * Engine readers only map their own wire format onto these calls: assistant
 * segmentation, tool-step pairing, usage maths, the streaming window and the
 * background-task projection live here once instead of per reader.
 */
export class TranscriptBuilder {
  readonly messages: SessionMessage[] = [];
  currentAssistant?: SessionMessage;
  currentModelId?: string;
  currentModeId?: string;
  currentThinkingLevel?: string;

  private readonly toolSteps = new Map<string, SessionTraceStep>();
  private readonly unmatchedToolIds = new Set<string>();
  private readonly backgroundTasks = new Map<string, SessionBackgroundTask>();
  private lastRunningTask?: SessionBackgroundTask;
  private readonly totals: Required<
    Pick<
      TranscriptUsageInput,
      'inputTokens' | 'outputTokens' | 'reasoningTokens' | 'cacheReadTokens'
    > & { cacheWriteTokens: number; cost: number }
  > = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    cost: 0,
  };
  private hasUsage = false;
  private contextTokens?: number;
  private contextWindow?: number;
  private outputLimit?: number;
  private speed?: SessionUsage['speed'];

  constructor(private readonly options: TranscriptBuilderOptions) {}

  /** Starts a new assistant message unless one is already open. */
  ensureAssistant(
    init: TranscriptMessageInit & {
      model?: string;
      thinkingLevel?: string;
    },
  ): SessionMessage {
    if (this.currentAssistant) {
      return this.currentAssistant;
    }
    const message: SessionMessage = {
      id: init.id,
      role: 'assistant',
      text: '',
      createdAt: init.createdAt,
      ...(init.model ? { model: init.model } : {}),
      ...(init.thinkingLevel ? { thinkingLevel: init.thinkingLevel } : {}),
    };
    this.messages.push(message);
    this.currentAssistant = message;
    return message;
  }

  /** Closes the open assistant message (new user/system turn). */
  closeAssistant(): void {
    this.currentAssistant = undefined;
  }

  pushUser(init: TranscriptUserInit): SessionMessage {
    this.closeAssistant();
    const message: SessionMessage = {
      id: init.id,
      role: 'user',
      text: init.text,
      createdAt: init.createdAt,
      ...(init.attachments && init.attachments.length > 0
        ? { attachments: init.attachments }
        : {}),
    };
    this.messages.push(message);
    return message;
  }

  pushSystem(init: TranscriptSystemInit): SessionMessage {
    this.closeAssistant();
    const message: SessionMessage = {
      id: init.id,
      role: 'system',
      systemKind: init.systemKind,
      text: init.text,
      createdAt: init.createdAt,
    };
    this.messages.push(message);
    return message;
  }

  pushCompaction(init: TranscriptCompactionInit): SessionMessage {
    this.closeAssistant();
    const message: SessionMessage = {
      id: init.id,
      role: 'compaction',
      text: init.text,
      createdAt: init.createdAt,
      ...(init.tokensBefore !== undefined
        ? { tokensBefore: init.tokensBefore }
        : {}),
    };
    this.messages.push(message);
    return message;
  }

  appendAssistantText(
    chunk: string,
    options?: { separateParagraphs?: boolean },
  ): void {
    if (!chunk || !this.currentAssistant) {
      return;
    }
    appendAssistantTextSegment(this.currentAssistant, chunk, options);
  }

  appendAssistantThought(
    chunk: string,
    init: {
      id: string;
      status?: SessionTraceStep['status'];
      startedAt?: number;
      durationMs?: number;
      /** Separator inserted between successive thought bodies (Pi/Codex). */
      joinWith?: string;
    },
  ): void {
    if (!chunk || !this.currentAssistant) {
      return;
    }
    const current = this.currentAssistant.thinking;
    this.currentAssistant.thinking = current
      ? `${current}${init.joinWith ?? ''}${chunk}`
      : chunk;
    this.appendStep({
      id: init.id,
      kind: 'thought',
      title: 'Thinking',
      content: chunk,
      preview: summarizeText(chunk),
      ...(init.startedAt !== undefined ? { startedAt: init.startedAt } : {}),
      ...(init.durationMs !== undefined ? { durationMs: init.durationMs } : {}),
      status: init.status ?? 'completed',
    });
  }

  appendStep(step: SessionTraceStep): void {
    if (!this.currentAssistant) {
      return;
    }
    appendAssistantStepSegment(this.currentAssistant, step);
  }

  /** Registers a tool step awaiting its result and appends it to the transcript. */
  addToolStep(callId: string, step: SessionTraceStep): void {
    this.toolSteps.set(callId, step);
    this.unmatchedToolIds.add(callId);
    this.appendStep(step);
  }

  toolStep(callId: string): SessionTraceStep | undefined {
    return this.toolSteps.get(callId);
  }

  /** Marks a tool call as answered so it no longer keeps the transcript streaming. */
  resolveToolStep(callId: string): SessionTraceStep | undefined {
    this.unmatchedToolIds.delete(callId);
    return this.toolSteps.get(callId);
  }

  /**
   * Adds per-turn token counts. Readers that only see cumulative snapshots
   * (e.g. Codex `total_token_usage`) use {@link setCumulativeUsage} instead.
   */
  addUsage(usage: TranscriptUsageInput): void {
    if (!hasObservedUsage(usage)) {
      return;
    }
    this.hasUsage = true;
    this.applyUsage(usage, (current, next) => current + next);
  }

  setCumulativeUsage(usage: TranscriptUsageInput): void {
    this.hasUsage = true;
    this.applyUsage(usage, (_current, next) => next);
  }

  setContext(context: {
    tokens?: number;
    window?: number;
    outputLimit?: number;
  }): void {
    if (context.tokens !== undefined) {
      this.contextTokens = context.tokens;
      this.hasUsage = true;
    }
    if (context.window !== undefined) {
      this.contextWindow = context.window;
      this.hasUsage = true;
    }
    if (context.outputLimit !== undefined) {
      this.outputLimit = context.outputLimit;
      this.hasUsage = true;
    }
  }

  setSpeed(speed: SessionUsage['speed']): void {
    this.speed = speed;
    this.hasUsage = true;
  }

  addBackgroundTask(key: string, task: SessionBackgroundTask): void {
    this.backgroundTasks.set(key, task);
    if (task.status === 'running') {
      this.lastRunningTask = task;
    }
  }

  backgroundTask(key: string): SessionBackgroundTask | undefined {
    return this.backgroundTasks.get(key);
  }

  findRunningTask(
    kind?: SessionBackgroundTask['kind'],
  ): SessionBackgroundTask | undefined {
    const cached = this.lastRunningTask;
    if (cached && cached.status === 'running' && (!kind || cached.kind === kind)) {
      return cached;
    }
    for (const task of this.backgroundTasks.values()) {
      if (task.status === 'running' && (!kind || task.kind === kind)) {
        this.lastRunningTask = task;
        return task;
      }
    }
    return undefined;
  }

  backgroundTaskValues(): SessionBackgroundTask[] {
    return [...new Set(this.backgroundTasks.values())];
  }

  /**
   * Finalizes the transcript: unmatched tool calls stop being "running" once the
   * source file went quiet, usage/background fields are projected, and an empty
   * transcript yields `undefined`.
   */
  build(): EngineSessionHistory | undefined {
    const streaming =
      this.unmatchedToolIds.size > 0 &&
      this.options.mtimeMs > 0 &&
      Date.now() - this.options.mtimeMs <= this.options.streamingWindowMs;

    if (!streaming) {
      for (const callId of this.unmatchedToolIds) {
        const step = this.toolSteps.get(callId);
        if (step?.status === 'running') {
          step.status = 'completed';
        }
      }
    }

    if (this.messages.length === 0) {
      return undefined;
    }

    const backgroundTasks = this.backgroundTaskValues();
    const runningBackground = backgroundTasks.filter(
      (task) => task.status === 'running',
    ).length;

    return {
      messages: this.messages,
      ...(this.currentModelId ? { currentModelId: this.currentModelId } : {}),
      ...(this.currentModeId ? { currentModeId: this.currentModeId } : {}),
      ...(this.currentThinkingLevel
        ? { currentThinkingLevel: this.currentThinkingLevel }
        : {}),
      ...(streaming ? { streaming: true } : {}),
      ...(runningBackground > 0
        ? { backgroundActive: true, activeSubagents: runningBackground }
        : {}),
      ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
      ...(this.hasUsage
        ? {
            usage: {
              ...(this.contextTokens !== undefined
                ? { contextTokens: this.contextTokens }
                : {}),
              ...(this.contextWindow !== undefined
                ? { contextWindow: this.contextWindow }
                : {}),
              ...(this.outputLimit !== undefined
                ? { outputLimit: this.outputLimit }
                : {}),
              ...(this.totals.inputTokens > 0
                ? { inputTokens: this.totals.inputTokens }
                : {}),
              ...(this.totals.outputTokens > 0
                ? { outputTokens: this.totals.outputTokens }
                : {}),
              ...(this.totals.reasoningTokens > 0
                ? { reasoningTokens: this.totals.reasoningTokens }
                : {}),
              ...(this.totals.cacheReadTokens > 0
                ? { cacheReadTokens: this.totals.cacheReadTokens }
                : {}),
              ...(this.totals.cacheWriteTokens > 0
                ? { cacheWriteTokens: this.totals.cacheWriteTokens }
                : {}),
              ...(this.totals.cost > 0 ? { cost: this.totals.cost } : {}),
              ...(this.speed ? { speed: this.speed } : {}),
            },
          }
        : {}),
    };
  }

  private applyUsage(
    usage: TranscriptUsageInput,
    combine: (current: number, next: number) => number,
  ): void {
    for (const key of USAGE_KEYS) {
      const next = usage[key];
      if (next !== undefined) {
        this.totals[key] = combine(this.totals[key], next);
      }
    }
    if (usage.contextTokens !== undefined) {
      this.contextTokens = usage.contextTokens;
    }
    if (usage.contextWindow !== undefined) {
      this.contextWindow = usage.contextWindow;
    }
    if (usage.outputLimit !== undefined) {
      this.outputLimit = usage.outputLimit;
    }
  }
}
