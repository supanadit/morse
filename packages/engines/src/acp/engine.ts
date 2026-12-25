import type {
  EngineEvent,
  EngineInteractionRequest,
  EngineModelOption,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type {
  ElicitationField,
  ElicitationFieldOption,
  PermissionOption,
  SlashCommandOption,
} from '@morse/protocol';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import type { EngineNative } from '../native/adapter.js';
import { AcpClient } from './client.js';
import { AcpSession } from './session.js';
import type {
  AcpSessionLoadResult,
  AcpSessionNewResult,
  AcpSessionUpdateParams,
} from './types.js';

export type AcpEngineOptions = BaseEngineOptions;

/**
 * Base class for CLI engines communicating via the Agent Client Protocol (ACP).
 */
export abstract class AcpEngine extends BaseEngine {
  private client?: AcpClient;
  private unsubscribeUpdates?: () => void;
  private readonly sessions = new Map<string, AcpSession>();
  private readonly sessionCommands = new Map<string, SlashCommandOption[]>();
  private readonly loadingReplays = new Map<string, EngineEvent[]>();
  protected readonly authMethodId?: string;

  constructor(options: AcpEngineOptions = {}, native?: EngineNative) {
    super(options, native);
  }

  override async start(): Promise<void> {
    if (this.client?.isRunning) {
      return;
    }

    const client = new AcpClient({
      command: this.executableCommand,
      args: this.args,
      env: this.executableEnv,
      onServerRequest: (method, params) =>
        this.handleServerRequest(method, params),
    });

    this.unsubscribeUpdates = client.onNotification(
      'session/update',
      (params) => this.handleSessionUpdate(params as AcpSessionUpdateParams),
    );

    const initResult = await client.start({
      protocolVersion: 1,
      clientCapabilities: {
        elicitation: {
          form: {},
        },
      },
    });
    if (
      this.authMethodId &&
      initResult.authMethods?.some((m) => m.id === this.authMethodId)
    ) {
      try {
        await client.authenticate({ methodId: this.authMethodId });
      } catch (error) {
        this.unsubscribeUpdates?.();
        this.unsubscribeUpdates = undefined;
        await client.dispose();
        throw error;
      }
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
    let acpSessions: EngineSessionSummary[] | undefined;
    let acpError: unknown;

    try {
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
      acpSessions = all;
    } catch (error) {
      acpError = error;
    }

    let nativeSessions: EngineSessionSummary[] | undefined;
    if (this.native?.listSessions) {
      try {
        nativeSessions = await this.native.listSessions(
          options,
          this.executableEnv ?? process.env,
        );
      } catch {
        // Ignore native fallback failures when ACP succeeded.
      }
    }

    if (acpSessions === undefined) {
      if (nativeSessions !== undefined) {
        return this.enrichSessionSummaries(nativeSessions);
      }
      throw acpError;
    }

    if (nativeSessions && nativeSessions.length > 0) {
      const byId = new Map<string, EngineSessionSummary>();
      for (const s of acpSessions) {
        byId.set(s.sessionId, s);
      }
      for (const s of nativeSessions) {
        if (!byId.has(s.sessionId)) {
          byId.set(s.sessionId, s);
        }
      }
      return this.enrichSessionSummaries([...byId.values()]);
    }

    return this.enrichSessionSummaries(acpSessions);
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
    this.enrichSessionModels(session);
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

    this.emitEvent(event);
  }

  private async handleServerRequest(
    method: string,
    params: unknown,
  ): Promise<unknown> {
    if (method === 'session/request_permission') {
      const parsed = parsePermissionRequest(params);
      if (!this.interactionHandler || parsed.options.length === 0) {
        return { outcome: { outcome: 'cancelled' } };
      }

      const resolution = await this.interactionHandler(parsed.request);
      if (resolution.action === 'select' && resolution.optionId) {
        return {
          outcome: { outcome: 'selected', optionId: resolution.optionId },
        };
      }
      return { outcome: { outcome: 'cancelled' } };
    }

    if (method === 'elicitation/create') {
      const parsed = parseElicitationRequest(params);
      if (!this.interactionHandler || !parsed) {
        return { action: 'cancel' };
      }

      const resolution = await this.interactionHandler(parsed);
      if (resolution.action === 'accept') {
        return { action: 'accept', content: resolution.content };
      }
      if (resolution.action === 'decline') {
        return { action: 'decline' };
      }
      return { action: 'cancel' };
    }

    return { outcome: { outcome: 'cancelled' } };
  }
}

function parsePermissionRequest(params: unknown): {
  request: EngineInteractionRequest;
  options: PermissionOption[];
} {
  const obj =
    params && typeof params === 'object'
      ? (params as Record<string, unknown>)
      : {};
  const sessionId =
    typeof obj['sessionId'] === 'string' ? obj['sessionId'] : undefined;
  const toolCall =
    obj['toolCall'] && typeof obj['toolCall'] === 'object'
      ? (obj['toolCall'] as Record<string, unknown>)
      : undefined;
  const rawOptions = Array.isArray(obj['options']) ? obj['options'] : [];
  const options: PermissionOption[] = [];
  for (const item of rawOptions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec['optionId'] !== 'string' || !rec['optionId']) continue;
    options.push({
      optionId: rec['optionId'],
      name:
        typeof rec['name'] === 'string' && rec['name'].trim()
          ? rec['name'].trim()
          : rec['optionId'],
      ...(typeof rec['kind'] === 'string' ? { kind: rec['kind'] } : {}),
    });
  }

  const toolTitle =
    typeof toolCall?.['title'] === 'string' && toolCall['title'].trim()
      ? toolCall['title'].trim()
      : undefined;
  const toolKind =
    typeof toolCall?.['kind'] === 'string' ? toolCall['kind'] : undefined;
  const toolCallId =
    typeof toolCall?.['toolCallId'] === 'string'
      ? toolCall['toolCallId']
      : undefined;

  return {
    options,
    request: {
      ...(sessionId ? { sessionId } : {}),
      kind: 'permission',
      title: toolTitle ?? 'Permission required',
      ...(toolCallId ? { toolCallId } : {}),
      ...(toolTitle ? { toolTitle } : {}),
      ...(toolKind ? { toolKind } : {}),
      ...(toolCall?.['rawInput'] !== undefined
        ? { rawInput: toolCall['rawInput'] }
        : {}),
      options,
    },
  };
}

function parseElicitationRequest(
  params: unknown,
): EngineInteractionRequest | undefined {
  if (!params || typeof params !== 'object') {
    return undefined;
  }
  const obj = params as Record<string, unknown>;
  if (obj['mode'] !== undefined && obj['mode'] !== 'form') {
    return undefined;
  }

  const sessionId =
    typeof obj['sessionId'] === 'string' ? obj['sessionId'] : undefined;
  const toolCallId =
    typeof obj['toolCallId'] === 'string' ? obj['toolCallId'] : undefined;
  const message =
    typeof obj['message'] === 'string' ? obj['message'].trim() : '';
  const schema =
    obj['requestedSchema'] && typeof obj['requestedSchema'] === 'object'
      ? (obj['requestedSchema'] as Record<string, unknown>)
      : undefined;

  const fields = parseElicitationFields(schema);
  if (fields.length === 0) {
    return undefined;
  }

  const schemaTitle =
    typeof schema?.['title'] === 'string' && schema['title'].trim()
      ? schema['title'].trim()
      : undefined;

  return {
    ...(sessionId ? { sessionId } : {}),
    kind: 'elicitation',
    title: schemaTitle ?? 'Question',
    ...(message ? { description: message } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    fields,
  };
}

function parseElicitationFields(
  schema: Record<string, unknown> | undefined,
): ElicitationField[] {
  if (!schema) return [];
  const props =
    schema['properties'] && typeof schema['properties'] === 'object'
      ? (schema['properties'] as Record<string, unknown>)
      : undefined;
  if (!props) return [];

  const requiredSet = new Set(
    Array.isArray(schema['required'])
      ? schema['required'].filter((v): v is string => typeof v === 'string')
      : [],
  );

  const fields: ElicitationField[] = [];
  for (const [name, rawProp] of Object.entries(props)) {
    if (!rawProp || typeof rawProp !== 'object') continue;
    const prop = rawProp as Record<string, unknown>;
    const rawType = typeof prop['type'] === 'string' ? prop['type'] : 'string';
    const title =
      typeof prop['title'] === 'string' && prop['title'].trim()
        ? prop['title'].trim()
        : name;
    const description =
      typeof prop['description'] === 'string' && prop['description'].trim()
        ? prop['description'].trim()
        : undefined;

    if (rawType === 'array') {
      const items =
        prop['items'] && typeof prop['items'] === 'object'
          ? (prop['items'] as Record<string, unknown>)
          : undefined;
      const options = items ? extractSchemaOptions(items) : undefined;
      const defaultValue = Array.isArray(prop['default'])
        ? prop['default'].filter((v): v is string => typeof v === 'string')
        : undefined;
      fields.push({
        name,
        title,
        ...(description ? { description } : {}),
        type: 'array',
        required: requiredSet.has(name),
        multiple: true,
        ...(options?.length ? { options } : {}),
        ...(defaultValue ? { defaultValue } : {}),
      });
      continue;
    }

    if (rawType === 'boolean') {
      fields.push({
        name,
        title,
        ...(description ? { description } : {}),
        type: 'boolean',
        required: requiredSet.has(name),
        ...(typeof prop['default'] === 'boolean'
          ? { defaultValue: prop['default'] }
          : {}),
      });
      continue;
    }

    if (rawType === 'number' || rawType === 'integer') {
      fields.push({
        name,
        title,
        ...(description ? { description } : {}),
        type: rawType,
        required: requiredSet.has(name),
        ...(typeof prop['default'] === 'number'
          ? { defaultValue: prop['default'] }
          : {}),
      });
      continue;
    }

    const options = extractSchemaOptions(prop);
    fields.push({
      name,
      title,
      ...(description ? { description } : {}),
      type: 'string',
      required: requiredSet.has(name),
      ...(options?.length ? { options } : {}),
      ...(typeof prop['default'] === 'string'
        ? { defaultValue: prop['default'] }
        : {}),
    });
  }

  return fields;
}

function extractSchemaOptions(
  schema: Record<string, unknown>,
): ElicitationFieldOption[] | undefined {
  const choices = Array.isArray(schema['oneOf'])
    ? schema['oneOf']
    : Array.isArray(schema['anyOf'])
      ? schema['anyOf']
      : undefined;
  if (choices) {
    const out: ElicitationFieldOption[] = [];
    for (const item of choices) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec['const'] !== 'string') continue;
      const label =
        typeof rec['title'] === 'string' && rec['title'].trim()
          ? rec['title'].trim()
          : rec['const'];
      const description =
        typeof rec['description'] === 'string' && rec['description'].trim()
          ? rec['description'].trim()
          : undefined;
      out.push({
        value: rec['const'],
        label,
        ...(description ? { description } : {}),
      });
    }
    if (out.length > 0) return out;
  }

  if (Array.isArray(schema['enum'])) {
    const enumNames = Array.isArray(schema['enumNames'])
      ? schema['enumNames']
      : [];
    const out: ElicitationFieldOption[] = [];
    schema['enum'].forEach((val, idx) => {
      if (typeof val !== 'string') return;
      const named = enumNames[idx];
      out.push({
        value: val,
        label: typeof named === 'string' && named.trim() ? named.trim() : val,
      });
    });
    if (out.length > 0) return out;
  }

  return undefined;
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

function resolveCurrentOptionId(
  options: readonly { id: string }[],
  ...candidates: Array<string | undefined>
): string | undefined {
  return candidates.find((id) => Boolean(id)) ?? options[0]?.id;
}

export function extractModels(
  result?: AcpSessionNewResult | AcpSessionLoadResult,
): { models: EngineModelOption[]; currentModelId?: string } {
  const modelConfig = result?.configOptions?.find(
    (opt) => opt.category === 'model' || opt.id === 'model',
  );
  if (modelConfig?.options?.length) {
    const models = modelConfig.options.map((opt) => ({
      id: opt.value,
      name: opt.name,
    }));
    return {
      models,
      currentModelId: resolveCurrentOptionId(
        models,
        modelConfig.currentValue,
        result?.models?.currentModelId,
      ),
    };
  }

  if (result?.models?.availableModels?.length) {
    const models = result.models.availableModels.map((m) => ({
      id: m.modelId,
      name: m.name,
    }));
    return {
      models,
      currentModelId: resolveCurrentOptionId(models, result.models.currentModelId),
    };
  }

  return { models: [] };
}

export function extractModes(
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
    const modes = modeConfig.options.map((opt) => ({
      id: opt.value,
      name: opt.name,
      ...(opt.description ? { description: opt.description } : {}),
    }));
    return {
      modes,
      currentModeId: resolveCurrentOptionId(
        modes,
        modeConfig.currentValue,
        result?.modes?.currentModeId,
      ),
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
    const modes = result.modes.availableModes.map((m) => ({
      id: m.id,
      name: m.name,
      ...(m.description ? { description: m.description } : {}),
    }));
    return {
      modes,
      currentModeId: resolveCurrentOptionId(modes, result.modes.currentModeId),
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
