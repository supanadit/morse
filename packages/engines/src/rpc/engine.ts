import { randomUUID } from 'node:crypto';
import type {
  EngineModelOption,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { SlashCommandOption } from '@morse/protocol';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import type { EngineNative } from '../native/adapter.js';
import { RpcClient } from './client.js';
import { RpcSession } from './session.js';
import type {
  RpcCommandInfo,
  RpcModelInfo,
  RpcSessionStateData,
} from './types.js';

export type RpcEngineOptions = BaseEngineOptions;

/**
 * Abstract base class for CLI engines communicating via JSONL stdio RPC
 * (such as `pi --mode rpc`).
 *
 * Each session owns a dedicated RPC subprocess. When global capabilities like
 * `listSessions` or model metadata are not exposed by the RPC protocol,
 * {@link RpcEngine} falls back to the attached {@link EngineNative} adapter.
 */
export abstract class RpcEngine extends BaseEngine {
  private readonly sessions = new Map<string, RpcSession>();

  constructor(options: RpcEngineOptions = {}, native?: EngineNative) {
    super(options, native);
  }

  override async start(): Promise<void> {}

  override async stop(): Promise<void> {
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((session) => session.close()));
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const args = this.buildSessionArgs({ sessionId: options.sessionId });
    return this.spawnSession(options.cwd, args, options.sessionId);
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.client.isRunning) {
      return existing;
    }
    const target = this.resolveSessionTarget(sessionId);
    const args = this.buildSessionArgs({ sessionTarget: target });
    return this.spawnSession(cwd, args, sessionId);
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    if (!this.native?.listSessions) {
      return [];
    }
    const sessions =
      (await this.native.listSessions(
        options,
        this.executableEnv ?? process.env,
      )) ?? [];
    return this.enrichSessionSummaries(sessions);
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const target = this.resolveSessionTarget(sessionId);
    const args = this.buildSessionArgs({ sessionTarget: target });
    const client = new RpcClient({
      command: this.executableCommand,
      args,
      cwd,
      env: this.executableEnv,
    });
    client.start();

    try {
      if (options?.messageId) {
        await client.request({ type: 'fork', entryId: options.messageId });
      } else {
        await client.request({ type: 'clone' });
      }
      return await this.hydrateSession(client, cwd);
    } catch (error) {
      await client.dispose().catch(() => {});
      throw error;
    }
  }

  protected buildSessionArgs(params: {
    sessionId?: string;
    sessionTarget?: string;
  }): string[] {
    const base = [...(this.args ?? ['--mode', 'rpc'])];
    if (params.sessionTarget) {
      base.push('--session', params.sessionTarget);
    } else if (params.sessionId) {
      base.push('--session-id', params.sessionId);
    }
    return base;
  }

  protected resolveSessionTarget(sessionId: string): string {
    return sessionId;
  }

  private async spawnSession(
    cwd: string,
    args: string[],
    fallbackId?: string,
  ): Promise<RpcSession> {
    const client = new RpcClient({
      command: this.executableCommand,
      args,
      cwd,
      env: this.executableEnv,
    });
    client.start();

    try {
      return await this.hydrateSession(client, cwd, fallbackId);
    } catch (error) {
      await client.dispose().catch(() => {});
      throw error;
    }
  }

  private async hydrateSession(
    client: RpcClient,
    cwd: string,
    fallbackId?: string,
  ): Promise<RpcSession> {
    const state = await client.request<RpcSessionStateData>({
      type: 'get_state',
    });
    const [modelsRes, thinkingRes, commandsRes] = await Promise.all([
      client
        .request<{ models?: RpcModelInfo[] }>({ type: 'get_available_models' })
        .catch(() => undefined),
      client
        .request<{ levels?: string[] }>({
          type: 'get_available_thinking_levels',
        })
        .catch(() => undefined),
      client
        .request<{ commands?: RpcCommandInfo[] }>({ type: 'get_commands' })
        .catch(() => undefined),
    ]);

    const sessionId = state?.sessionId ?? fallbackId ?? randomUUID();
    const models: EngineModelOption[] = (modelsRes?.models ?? []).map((m) => ({
      id: m.provider && !m.id.includes('/') ? `${m.provider}/${m.id}` : m.id,
      name: m.name ?? m.id,
      ...(m.provider ? { provider: m.provider } : {}),
      ...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
      ...(m.maxTokens ? { outputLimit: m.maxTokens } : {}),
      ...(m.input?.length ? { capabilities: m.input } : {}),
    }));

    const currentModelId = resolveStateModelId(state?.model, models);
    const thinkingLevels: EngineModelOption[] = (thinkingRes?.levels ?? []).map(
      (level) => ({
        id: level,
        name: level.charAt(0).toUpperCase() + level.slice(1),
      }),
    );
    const commands: SlashCommandOption[] = (commandsRes?.commands ?? [])
      .filter((c) => typeof c.name === 'string' && c.name.trim().length > 0)
      .map((c) => ({
        name: c.name.trim(),
        ...(c.description ? { description: c.description } : {}),
        ...(c.inputHint ? { inputHint: c.inputHint } : {}),
      }));

    const session = new RpcSession(sessionId, cwd, this, client, {
      models,
      currentModelId,
      thinkingLevels,
      currentThinkingLevel: state?.thinkingLevel,
      commands,
      onEngineEvent: (event) => this.emitEvent(event),
      onClose: () => {
        this.sessions.delete(sessionId);
      },
    });
    this.enrichSessionModels(session);
    this.sessions.set(sessionId, session);
    return session;
  }
}

function resolveStateModelId(
  raw: RpcSessionStateData['model'],
  models: readonly EngineModelOption[],
): string | undefined {
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object' && typeof raw.id === 'string' && raw.id) {
    return raw.provider && !raw.id.includes('/')
      ? `${raw.provider}/${raw.id}`
      : raw.id;
  }
  return models[0]?.id;
}
