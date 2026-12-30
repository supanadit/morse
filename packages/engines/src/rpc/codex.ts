import type {
  EngineCapabilities,
  EngineModelOption,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota } from '@morse/protocol';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import {
  CodexNative,
  parseCodexRateLimitsResponse,
} from '../native/codex/index.js';
import { asObject as asRecord, asString } from '../native/shared/json.js';
import { CodexAppServerClient } from './codex-client.js';
import { CodexAppServerSession } from './codex-session.js';

export { CodexAppServerClient, CodexAppServerSession };
export type CodexAppServerOptions = BaseEngineOptions;

/**
 * OpenAI Codex engine speaking Codex's first-party `codex app-server` JSON-RPC
 * protocol directly over stdio (no `codex-acp` bridge required), sharing
 * {@link CodexNative} for `$CODEX_HOME` config discovery and fallback.
 */
export class EngineCodexAppServer extends BaseEngine {
  readonly id = 'codex';
  readonly name = 'Codex';
  readonly transport = 'app-server';
  readonly command = 'codex';
  override readonly args = ['app-server', '--stdio'];
  override readonly envs = ['BINARY_PATH_CODEX'];
  override readonly knownDirectories = ['.local/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: false,
    models: true,
    resume: true,
    messageEdit: false,
    messageFork: true,
    quota: true,
    tui: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  private client?: CodexAppServerClient;
  private unsubscribeNotifications?: () => void;
  private readonly sessions = new Map<string, CodexAppServerSession>();

  constructor(options: CodexAppServerOptions = {}) {
    super(options, new CodexNative());
  }

  override async start(): Promise<void> {
    if (this.client?.isRunning) return;
    const client = new CodexAppServerClient({
      command: this.executableCommand,
      args: this.args,
      env: this.executableEnv,
    });
    this.unsubscribeNotifications = client.onNotification(
      (method, params, reply) => {
        const threadId = asString(params['threadId']);
        const session = threadId ? this.sessions.get(threadId) : undefined;
        session?.handleNotification(method, params, reply);
      },
    );
    try {
      await client.start();
    } catch (error) {
      this.unsubscribeNotifications?.();
      this.unsubscribeNotifications = undefined;
      await client.dispose().catch(() => {});
      throw error;
    }
    this.client = client;
  }

  override async stop(): Promise<void> {
    this.unsubscribeNotifications?.();
    this.unsubscribeNotifications = undefined;
    const active = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(active.map((s) => s.close()));
    await this.client?.dispose();
    this.client = undefined;
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const { models, thinkingLevels, defaultModelId } =
      await this.fetchModels(client);
    const result = await client.call('thread/start', { cwd: options.cwd });
    const thread = asRecord(result['thread']);
    const threadId = asString(thread?.['id']);
    if (!threadId) {
      throw new Error('Codex app-server did not return a thread ID.');
    }
    return this.trackSession(
      threadId,
      options.cwd,
      client,
      models,
      asString(result['model']) ?? defaultModelId,
      thinkingLevels,
      asString(result['reasoningEffort']),
    );
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const client = this.requireClient();
    const { models, thinkingLevels, defaultModelId } =
      await this.fetchModels(client);
    const result = await client.call('thread/resume', {
      threadId: sessionId,
      cwd,
    });
    return this.trackSession(
      sessionId,
      cwd,
      client,
      models,
      asString(result['model']) ?? defaultModelId,
      thinkingLevels,
      asString(result['reasoningEffort']),
    );
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const client = this.requireClient();
    const summaries: EngineSessionSummary[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;

    for (let page = 0; page < 50; page += 1) {
      const res = await client.call('thread/list', {
        ...(cursor ? { cursor } : {}),
        limit: 100,
        archived: false,
      });
      const rows = Array.isArray(res['data']) ? res['data'] : [];
      for (const raw of rows) {
        const row = asRecord(raw);
        const id = asString(row?.['id']);
        const cwd = asString(row?.['cwd']) ?? '';
        if (!id) continue;
        if (options?.cwd && cwd !== options.cwd) continue;
        const updatedSec =
          typeof row?.['updatedAt'] === 'number' ? row['updatedAt'] : undefined;
        const title =
          asString(row?.['name']) ??
          asString(row?.['preview'])?.split('\n')[0]?.slice(0, 160);
        const forkedFromId = asString(row?.['forkedFromId']);
        summaries.push({
          sessionId: id,
          cwd,
          ...(title ? { title } : {}),
          ...(updatedSec !== undefined
            ? { updatedAt: new Date(updatedSec * 1000).toISOString() }
            : {}),
          ...(forkedFromId
            ? { parentSessionId: forkedFromId, origin: 'fork' as const }
            : {}),
        });
      }
      const next = asString(res['nextCursor']);
      if (!next || seenCursors.has(next)) break;
      seenCursors.add(next);
      cursor = next;
    }

    return this.enrichSessionSummaries(summaries);
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const { models, thinkingLevels, defaultModelId } =
      await this.fetchModels(client);
    const result = await client.call('thread/fork', {
      threadId: sessionId,
      cwd,
      ...(options?.messageId ? { lastTurnId: options.messageId } : {}),
    });
    const forkedId = asString(asRecord(result['thread'])?.['id']);
    if (!forkedId) {
      throw new Error('Codex app-server fork did not return a thread ID.');
    }
    return this.trackSession(
      forkedId,
      cwd,
      client,
      models,
      asString(result['model']) ?? defaultModelId,
      thinkingLevels,
      asString(result['reasoningEffort']),
    );
  }

  override async deleteSession(sessionId: string): Promise<void> {
    const client = this.requireClient();
    await client.call('thread/delete', { threadId: sessionId });
    const existing = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    await existing?.close();
  }

  override async getQuota(): Promise<EngineQuota | undefined> {
    if (this.client?.isRunning) {
      const response = await this.client.call('account/rateLimits/read', {});
      return parseCodexRateLimitsResponse(response);
    }
    return this.native?.getQuota?.(this.nativeContext());
  }

  private requireClient(): CodexAppServerClient {
    if (!this.client?.isRunning) {
      throw new Error(`${this.name} app-server engine is not started.`);
    }
    return this.client;
  }

  private async fetchModels(client: CodexAppServerClient): Promise<{
    models: EngineModelOption[];
    thinkingLevels: EngineModelOption[];
    defaultModelId?: string;
  }> {
    try {
      const res = await client.call('model/list', {});
      const rows = Array.isArray(res['data']) ? res['data'] : [];
      const models: EngineModelOption[] = [];
      let defaultModelId: string | undefined;
      const effortSet = new Set<string>();

      for (const raw of rows) {
        const row = asRecord(raw);
        const id = asString(row?.['model']);
        if (!id) continue;
        models.push({
          id,
          name: asString(row?.['displayName']) ?? id,
          provider: 'openai',
        });
        if (row?.['isDefault'] === true && !defaultModelId) {
          defaultModelId = id;
        }
        const efforts = Array.isArray(row?.['supportedReasoningEfforts'])
          ? row['supportedReasoningEfforts']
          : [];
        for (const e of efforts) {
          const val = asString(asRecord(e)?.['reasoningEffort']);
          if (val) effortSet.add(val);
        }
      }

      const thinkingLevels = [...effortSet].map((level) => ({
        id: level,
        name: level.charAt(0).toUpperCase() + level.slice(1),
      }));
      return { models, thinkingLevels, defaultModelId };
    } catch {
      return { models: [], thinkingLevels: [] };
    }
  }

  private trackSession(
    threadId: string,
    cwd: string,
    client: CodexAppServerClient,
    models: EngineModelOption[],
    currentModelId: string | undefined,
    thinkingLevels: EngineModelOption[],
    currentThinkingLevel: string | undefined,
  ): CodexAppServerSession {
    const session = new CodexAppServerSession(threadId, cwd, this, client, {
      models,
      currentModelId,
      thinkingLevels,
      currentThinkingLevel,
      onEngineEvent: (event) => this.emitEvent(event),
      onClose: () => {
        this.sessions.delete(threadId);
      },
    });
    this.enrichSessionModels(session);
    this.sessions.set(threadId, session);
    return session;
  }
}
