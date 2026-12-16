import {
  EngineCLI,
  type EngineEvent,
  type EngineModelOption,
  type EngineSession,
  type EngineSessionForkOptions,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import { AcpClient } from './acp-client.js';
import { AcpSession } from './acp-session.js';
import type {
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
} from './acp-types.js';

export interface AcpEngineOptions {
  executablePath?: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Base class for CLI engines communicating via the Agent Client Protocol (ACP).
 */
export abstract class AcpEngine extends EngineCLI {
  private client?: AcpClient;
  private unsubscribeUpdates?: () => void;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly sessionCommands = new Map<string, SlashCommandOption[]>();
  private readonly loadingReplays = new Map<string, EngineEvent[]>();
  private readonly listeners = new Set<(event: EngineEvent) => void>();
  protected readonly authMethodId?: string;

  constructor(private readonly options: AcpEngineOptions = {}) {
    super();
  }

  protected get executableCommand(): string {
    return this.options.executablePath ?? this.command;
  }

  protected get executableEnv(): NodeJS.ProcessEnv | undefined {
    const baseEnv = this.options.env ?? process.env;
    return this.buildEnv(baseEnv) ?? this.options.env;
  }

  override async start(): Promise<void> {
    if (this.client?.isRunning) {
      return;
    }

    const client = new AcpClient({
      command: this.options.executablePath ?? this.command,
      args: this.args,
      env: this.executableEnv,
    });

    this.unsubscribeUpdates = client.onNotification(
      'session/update',
      (params) => this.handleSessionUpdate(params as AcpSessionUpdateParams),
    );

    const initResult = await client.start();
    if (
      this.authMethodId &&
      initResult.authMethods?.some((m) => m.id === this.authMethodId)
    ) {
      await client.authenticate({ methodId: this.authMethodId });
    }
    this.client = client;
  }

  override async stop(): Promise<void> {
    this.unsubscribeUpdates?.();
    this.unsubscribeUpdates = undefined;

    for (const session of [...this.sessions.values()]) {
      await session.close();
    }
    this.sessions.clear();

    await this.client?.dispose();
    this.client = undefined;
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const result = await client.newSession({
      cwd: options.cwd,
      ...(options.additionalDirectories
        ? { additionalDirectories: options.additionalDirectories }
        : {}),
    });

    return this.trackSession(result.sessionId, options.cwd, client, result);
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const replayBuffer: EngineEvent[] = [];
    this.loadingReplays.set(sessionId, replayBuffer);
    try {
      const result = await client.loadSession({ sessionId, cwd });
      return this.trackSession(
        sessionId,
        cwd,
        client,
        result,
        replayBuffer,
      );
    } finally {
      this.loadingReplays.delete(sessionId);
    }
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const client = this.requireClient();
    const all: EngineSessionSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 50; page += 1) {
      const result = await client.listSessions({
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(cursor ? { cursor } : {}),
      });
      if (Array.isArray(result.sessions)) {
        all.push(...result.sessions);
      }
      const next = result.nextCursor;
      if (!next || seenCursors.has(next)) {
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }

    return all;
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const forked = await client.forkSession({
      sessionId,
      cwd,
      ...(options?.messageId ? { messageId: options.messageId } : {}),
    });
    return this.trackSession(forked.sessionId, cwd, client);
  }

  override async deleteSession(sessionId: string): Promise<void> {
    const client = this.requireClient();
    await client.deleteSession({ sessionId });
    this.sessions.delete(sessionId);
  }

  override onEvent(handler: (event: EngineEvent) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  protected buildEnv(
    _baseEnv: NodeJS.ProcessEnv,
  ): NodeJS.ProcessEnv | undefined {
    return undefined;
  }

  private requireClient(): AcpClient {
    if (!this.client || !this.client.isRunning) {
      throw new Error(`${this.name} engine is not started.`);
    }
    return this.client;
  }

  private trackSession(
    sessionId: string,
    cwd: string,
    client: AcpClient,
    initResult?: AcpSessionNewResult | AcpSessionLoadResult,
    replayEvents?: EngineEvent[],
  ): AcpSession {
    const supportsClose = Boolean(
      client.initializeResult?.agentCapabilities?.sessionCapabilities?.close,
    );
    const { models, currentModelId } = extractModels(initResult);
    const { thinkingLevels, currentThinkingLevel, thinkingConfigId } =
      extractThinkingLevels(initResult);
    const { modes, currentModeId, modeConfigId } = extractModes(
      initResult,
      thinkingLevels,
    );
    const commands =
      this.sessionCommands.get(sessionId) ??
      extractCommandsFromEvents(replayEvents);
    const session = new AcpSession(sessionId, cwd, this, client, {
      supportsClose,
      models,
      currentModelId,
      modes,
      currentModeId,
      modeConfigId,
      thinkingLevels,
      currentThinkingLevel,
      thinkingConfigId,
      commands,
      replayEvents,
      onClose: () => {
        this.sessions.delete(sessionId);
        this.sessionCommands.delete(sessionId);
      },
    });
    this.sessions.set(sessionId, session);
    return session;
  }

  private handleSessionUpdate(params: AcpSessionUpdateParams | undefined): void {
    if (!params?.sessionId) {
      return;
    }

    const parsedCommands = extractAvailableCommands(params.update);
    if (parsedCommands) {
      this.sessionCommands.set(params.sessionId, parsedCommands);
    }

    const event: EngineEvent = {
      type: 'session/update',
      sessionId: params.sessionId,
      payload: params.update,
    };

    const replayBuffer = this.loadingReplays.get(params.sessionId);
    if (replayBuffer) {
      replayBuffer.push(event);
      return;
    }

    const session = this.sessions.get(params.sessionId);
    if (session && parsedCommands) {
      session.setCommands(parsedCommands);
    }
    session?.dispatchUpdate(params.update);

    for (const listener of [...this.listeners]) {
      listener(event);
    }
  }
}

export function extractAvailableCommands(
  update: unknown,
): SlashCommandOption[] | undefined {
  if (!update || typeof update !== 'object') {
    return undefined;
  }
  const record = update as Record<string, unknown>;
  if (record['sessionUpdate'] !== 'available_commands_update') {
    return undefined;
  }
  const rawList = record['availableCommands'];
  if (!Array.isArray(rawList)) {
    return undefined;
  }
  const result: SlashCommandOption[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const entry = item as Record<string, unknown>;
    const name = typeof entry['name'] === 'string' ? entry['name'].trim() : '';
    if (!name) continue;
    const description =
      typeof entry['description'] === 'string' && entry['description'].trim()
        ? entry['description'].trim()
        : undefined;
    const input =
      entry['input'] && typeof entry['input'] === 'object'
        ? (entry['input'] as Record<string, unknown>)
        : undefined;
    const inputHint =
      typeof input?.['hint'] === 'string' && input['hint'].trim()
        ? input['hint'].trim()
        : undefined;
    result.push({
      name,
      ...(description ? { description } : {}),
      ...(inputHint ? { inputHint } : {}),
    });
  }
  return result;
}

function extractCommandsFromEvents(
  events?: EngineEvent[],
): SlashCommandOption[] | undefined {
  if (!events?.length) return undefined;
  let latest: SlashCommandOption[] | undefined;
  for (const event of events) {
    const parsed = extractAvailableCommands(event.payload);
    if (parsed) {
      latest = parsed;
    }
  }
  return latest;
}

function extractModels(
  result?: AcpSessionNewResult | AcpSessionLoadResult,
): { models: EngineModelOption[]; currentModelId?: string } {
  const modelConfig = result?.configOptions?.find(
    (opt) => opt.category === 'model' || opt.id === 'model',
  );
  if (modelConfig?.options?.length) {
    return {
      models: modelConfig.options.map((opt) => ({
        id: opt.value,
        name: opt.name,
      })),
      currentModelId: modelConfig.currentValue,
    };
  }

  if (result?.models?.availableModels?.length) {
    return {
      models: result.models.availableModels.map((m) => ({
        id: m.modelId,
        name: m.name,
      })),
      currentModelId: result.models.currentModelId,
    };
  }

  return { models: [] };
}

function extractModes(
  result?: AcpSessionNewResult | AcpSessionLoadResult,
  thinkingLevels: readonly EngineModelOption[] = [],
): {
  modes: EngineModelOption[];
  currentModeId?: string;
  modeConfigId?: string;
} {
  const modeConfig = result?.configOptions?.find(
    (opt) => opt.category === 'mode' || opt.id === 'mode',
  );
  if (modeConfig?.options?.length) {
    return {
      modes: modeConfig.options.map((opt) => ({
        id: opt.value,
        name: opt.name,
        ...(opt.description ? { description: opt.description } : {}),
      })),
      currentModeId: modeConfig.currentValue,
      modeConfigId: modeConfig.id,
    };
  }

  if (result?.modes?.availableModes?.length) {
    const thinkingIds = new Set(thinkingLevels.map((t) => t.id));
    const isDuplicateOfThinking =
      thinkingIds.size > 0 &&
      result.modes.availableModes.every((m) => thinkingIds.has(m.id));
    if (isDuplicateOfThinking) {
      return { modes: [] };
    }
    return {
      modes: result.modes.availableModes.map((m) => ({
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
      })),
      currentModeId: result.modes.currentModeId,
    };
  }

  return { modes: [] };
}

function extractThinkingLevels(
  result?: AcpSessionNewResult | AcpSessionLoadResult,
): {
  thinkingLevels: EngineModelOption[];
  currentThinkingLevel?: string;
  thinkingConfigId?: string;
} {
  const thinkingConfig = result?.configOptions?.find(
    (opt) =>
      opt.category === 'thought_level' ||
      opt.category === 'reasoning' ||
      opt.id === 'thought_level' ||
      opt.id === 'thinking' ||
      opt.id === 'reasoning_effort',
  );
  if (thinkingConfig?.options?.length) {
    return {
      thinkingLevels: thinkingConfig.options.map((opt) => ({
        id: opt.value,
        name: formatThinkingLabel(opt.name || opt.value),
      })),
      currentThinkingLevel: thinkingConfig.currentValue,
      thinkingConfigId: thinkingConfig.id,
    };
  }
  return { thinkingLevels: [] };
}

function formatThinkingLabel(raw: string): string {
  const stripped = raw.replace(/^thinking:\s*/i, '').trim();
  if (!stripped) return raw;
  return stripped.charAt(0).toUpperCase() + stripped.slice(1);
}
