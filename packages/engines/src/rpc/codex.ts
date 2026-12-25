import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import {
  EngineSession,
  type Engine,
  type EngineCapabilities,
  type EngineEvent,
  type EngineModelOption,
  type EnginePromptOptions,
  type EngineSessionForkOptions,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { BaseEngine, type BaseEngineOptions } from '../engine.js';
import {
  CodexNative,
  parseCodexRateLimitsResponse,
} from '../native/codex.js';
import type { EngineQuota } from '@morse/protocol';

export type CodexAppServerOptions = BaseEngineOptions;

interface PendingRpc {
  resolve: (result: Record<string, unknown>) => void;
  reject: (error: Error) => void;
}

type CodexNotificationHandler = (
  method: string,
  params: Record<string, unknown>,
  reply?: (result: Record<string, unknown>) => void,
) => void;

/**
 * Stdio JSON-RPC client for Codex's native `codex app-server` protocol.
 */
export class CodexAppServerClient {
  private child?: ChildProcessWithoutNullStreams;
  private readline?: Interface;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly listeners = new Set<CodexNotificationHandler>();

  constructor(
    private readonly options: {
      command: string;
      args?: readonly string[];
      env?: NodeJS.ProcessEnv;
    },
  ) {}

  get isRunning(): boolean {
    return this.child !== undefined && !this.child.killed;
  }

  async start(): Promise<Record<string, unknown>> {
    if (this.child) {
      return {};
    }

    const child = spawn(this.options.command, [...(this.options.args ?? [])], {
      env: this.options.env ?? process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(process.platform === 'win32'
        ? { shell: true, windowsHide: true }
        : {}),
    });
    this.child = child;
    child.stderr.resume();

    const rl = createInterface({ input: child.stdout });
    this.readline = rl;
    rl.on('line', (line) => this.handleLine(line));

    child.once('error', (error) => {
      this.failAll(error);
      this.cleanup();
    });

    child.once('exit', (code, signal) => {
      this.failAll(
        new Error(
          `codex app-server exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`,
        ),
      );
      this.cleanup();
    });

    const initialized = await this.call('initialize', {
      clientInfo: { name: 'morse', version: '1.0.0' },
    });
    this.notify('initialized');
    return initialized;
  }

  call(
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<Record<string, unknown>> {
    const child = this.child;
    if (!child || !child.stdin.writable) {
      return Promise.reject(new Error('Codex app-server is not running.'));
    }

    const id = this.nextId++;
    return new Promise<Record<string, unknown>>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      child.stdin.write(
        `${JSON.stringify({ id, method, params })}\n`,
        (error) => {
          if (error) {
            this.pending.delete(id);
            reject(error);
          }
        },
      );
    });
  }

  notify(method: string, params?: Record<string, unknown>): void {
    const child = this.child;
    if (!child || !child.stdin.writable) return;
    child.stdin.write(
      `${JSON.stringify(params ? { method, params } : { method })}\n`,
    );
  }

  onNotification(handler: CodexNotificationHandler): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  async dispose(): Promise<void> {
    const child = this.child;
    if (!child) return;
    this.failAll(new Error('Codex app-server disposed.'));
    this.cleanup();
    if (!child.killed) {
      child.stdin.end();
      child.kill();
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let raw: unknown;
    try {
      raw = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    const frame = raw as Record<string, unknown>;

    const method = frame['method'];
    const id = frame['id'];

    if (typeof method === 'string') {
      const params = asRecord(frame['params']) ?? {};
      const reply =
        typeof id === 'number' || typeof id === 'string'
          ? (result: Record<string, unknown>) => {
              if (this.child?.stdin.writable) {
                this.child.stdin.write(`${JSON.stringify({ id, result })}\n`);
              }
            }
          : undefined;
      for (const listener of [...this.listeners]) {
        listener(method, params, reply);
      }
      return;
    }

    if (typeof id === 'number') {
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if ('error' in frame && frame['error']) {
        const err = asRecord(frame['error']);
        const msg =
          asString(err?.['message']) ??
          `Codex app-server error (${String(err?.['code'] ?? 'unknown')})`;
        pending.reject(new Error(msg));
        return;
      }
      pending.resolve(asRecord(frame['result']) ?? {});
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      pending.reject(error);
    }
    this.pending.clear();
  }

  private cleanup(): void {
    this.readline?.close();
    this.readline = undefined;
    this.child = undefined;
  }
}

export class CodexAppServerSession extends EngineSession {
  private activeTurnId?: string;
  private activePromptWaiter?: {
    resolve: () => void;
    reject: (error: Error) => void;
  };
  private closed = false;

  constructor(
    id: string,
    cwd: string,
    engine: Engine,
    private readonly client: CodexAppServerClient,
    private readonly config: {
      models?: EngineModelOption[];
      currentModelId?: string;
      thinkingLevels?: EngineModelOption[];
      currentThinkingLevel?: string;
      onEngineEvent?: (event: EngineEvent) => void;
      onClose?: () => void;
    },
  ) {
    super(id, cwd, engine);
    if (config.models?.length) this.models.push(...config.models);
    if (config.thinkingLevels?.length) {
      this.thinkingLevels.push(...config.thinkingLevels);
    }
    this.currentModelId = config.currentModelId;
    this.currentThinkingLevel = config.currentThinkingLevel;
  }

  async prompt(text: string, options?: EnginePromptOptions): Promise<void> {
    const input: Array<Record<string, unknown>> = [{ type: 'text', text }];
    for (const img of options?.images ?? []) {
      input.push({
        type: 'image',
        url: `data:${img.mimeType};base64,${img.data}`,
      });
    }
    for (const item of options?.media ?? []) {
      if (item.kind === 'image') {
        input.push({
          type: 'image',
          url: `data:${item.mimeType};base64,${item.data}`,
        });
      }
    }

    const done = new Promise<void>((resolve, reject) => {
      this.activePromptWaiter = { resolve, reject };
    });

    try {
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
    } catch (error) {
      this.activePromptWaiter = undefined;
      throw error;
    }

    await done;
  }

  async abort(): Promise<void> {
    if (!this.activeTurnId) return;
    await this.client.call('turn/interrupt', {
      threadId: this.id,
      turnId: this.activeTurnId,
    });
  }

  override async setModel(modelId: string): Promise<void> {
    this.currentModelId = modelId;
  }

  override async setThinkingLevel(level: string): Promise<void> {
    this.currentThinkingLevel = level;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.settlePrompt();
    if (this.client.isRunning) {
      await this.client
        .call('thread/unsubscribe', { threadId: this.id })
        .catch(() => {});
    }
    this.clearListeners();
    this.config.onClose?.();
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
        this.dispatchUpdate({
          sessionUpdate: 'tool_call',
          toolCallId,
          title,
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

  private dispatchUpdate(update: Record<string, unknown>): void {
    const event: EngineEvent = {
      type: 'session/update',
      sessionId: this.id,
      payload: update,
    };
    this.emit(event);
    this.config.onEngineEvent?.(event);
  }

  private settlePrompt(error?: Error): void {
    const waiter = this.activePromptWaiter;
    if (!waiter) return;
    this.activePromptWaiter = undefined;
    if (error) waiter.reject(error);
    else waiter.resolve();
  }
}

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

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'interactive',
        label: 'Codex TUI',
        description: 'Open interactive Codex CLI in a modal',
        command,
      },
      {
        id: 'login',
        label: 'Sign in to Codex',
        description: 'Sign in or manage Codex authentication',
        slashCommand: 'login',
        command,
        args: ['login'],
      },
      {
        id: 'mcp',
        label: 'Codex MCP',
        description: 'Manage Codex MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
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
