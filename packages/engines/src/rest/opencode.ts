import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import type {
  EngineCapabilities,
  EngineCompactOptions,
  EngineCompactResult,
  EngineModelOption,
  EnginePromptOptions,
  EngineSession,
  EngineSessionForkOptions,
  EngineSessionListOptions,
  EngineSessionOptions,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineQuota, EngineTuiAction } from '@morse/protocol';
import {
  OpenCodeNative,
  parseOpenCodeUsagePayload,
} from '../native/opencode/index.js';
import { RestEngine, type RestEngineOptions } from './engine.js';
import { RestSession } from './session.js';
import type {
  RestConnection,
  RestSessionInfo,
  RestSseEvent,
} from './types.js';

const OPENCODE_API_PREFIX = '/api';
const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;

/**
 * OpenCode engine communicating over OpenCode's native v2 HTTP REST + SSE API
 * (`opencode serve` or attached server URL), sharing {@link OpenCodeNative} for
 * local config/SQLite model catalog fallback, session lineage, and fast-path
 * history reads.
 */
export class EngineOpenCodeRest extends RestEngine {
  readonly id = 'opencode';
  readonly name = 'OpenCode';
  readonly transport = 'rest';
  readonly command = 'opencode';
  override readonly args = ['serve', '--hostname', '127.0.0.1', '--port', '0'];
  override readonly envs = [
    'BINARY_PATH_REST_OPENCODE',
    'BINARY_PATH_OPENCODE',
  ];
  override readonly knownDirectories = ['.opencode/bin'];
  override readonly capabilities: EngineCapabilities = {
    streaming: true,
    modes: true,
    models: true,
    resume: true,
    messageEdit: true,
    messageFork: true,
    quota: true,
    tui: true,
    nativeCompact: true,
    promptMedia: { image: true, audio: false, video: false },
  };

  constructor(options: RestEngineOptions = {}) {
    super(options, new OpenCodeNative());
  }

  protected override get eventStreamPath(): string {
    return '/event';
  }

  protected override async connect(): Promise<RestConnection> {
    const env = this.executableEnv ?? process.env;
    const configuredUrl =
      this.restOptions.url?.trim() || env['MORSE_OPENCODE_URL']?.trim();
    const configuredPassword =
      this.restOptions.password?.trim() ||
      env['MORSE_OPENCODE_PASSWORD']?.trim();

    if (configuredUrl) {
      const baseUrl = configuredUrl.replace(/\/+$/, '');
      const headers: Record<string, string> = configuredPassword
        ? { Authorization: basicAuthHeader(configuredPassword) }
        : {};
      return {
        baseUrl,
        apiPrefix: OPENCODE_API_PREFIX,
        headers,
        owned: false,
        close: async () => {},
      };
    }

    const password = randomBytes(24).toString('base64url');
    const child = spawn(this.executableCommand, [...this.args], {
      env: { ...env, OPENCODE_SERVER_PASSWORD: password },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(process.platform === 'win32'
        ? { shell: true, windowsHide: true }
        : {}),
    });

    try {
      const baseUrl = await waitForServerAnnouncement(
        child,
        this.executableCommand,
        this.restOptions.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS,
      );
      return {
        baseUrl,
        apiPrefix: OPENCODE_API_PREFIX,
        headers: { Authorization: basicAuthHeader(password) },
        owned: true,
        close: () => stopChild(child),
      };
    } catch (error) {
      await stopChild(child);
      throw error;
    }
  }

  override async createSession(
    options: EngineSessionOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const created = await client.post<RestSessionInfo>('/session', {
      directory: options.cwd,
    });
    if (!created?.id) {
      throw new Error('OpenCode REST server did not return a session ID.');
    }
    return this.buildSession(created.id, options.cwd, created);
  }

  override async loadSession(
    sessionId: string,
    cwd: string,
  ): Promise<EngineSession> {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return existing;
    }
    const client = this.requireClient();
    const info = await client
      .get<RestSessionInfo>(`/session/${encodeURIComponent(sessionId)}`)
      .catch(() => undefined);
    return this.buildSession(
      sessionId,
      info?.directory ?? info?.cwd ?? cwd,
      info,
    );
  }

  override async listSessions(
    options?: EngineSessionListOptions,
  ): Promise<EngineSessionSummary[]> {
    const client = this.requireClient();
    const raw = await client.get<RestSessionInfo[]>('/session');
    const list = Array.isArray(raw) ? raw : [];
    const filterCwd = options?.cwd?.trim();
    const summaries: EngineSessionSummary[] = [];

    for (const item of list) {
      if (!item?.id) continue;
      const cwd = item.directory ?? item.cwd ?? '';
      if (filterCwd && cwd !== filterCwd) continue;
      const updatedMs = item.time?.updated ?? item.time?.created;
      const updatedAt =
        item.updatedAt ??
        (typeof updatedMs === 'number'
          ? new Date(updatedMs).toISOString()
          : undefined);
      summaries.push({
        sessionId: item.id,
        cwd,
        ...(item.title ? { title: item.title } : {}),
        ...(updatedAt ? { updatedAt } : {}),
      });
    }

    return this.enrichSessionSummaries(summaries);
  }

  override async forkSession(
    sessionId: string,
    cwd: string,
    options?: EngineSessionForkOptions,
  ): Promise<EngineSession> {
    const client = this.requireClient();
    const forked = await client.post<RestSessionInfo>(
      `/session/${encodeURIComponent(sessionId)}/fork`,
      options?.messageId ? { messageID: options.messageId } : {},
    );
    if (!forked?.id) {
      throw new Error('OpenCode REST fork did not return a session ID.');
    }
    return this.buildSession(forked.id, cwd, forked);
  }

  override async deleteSession(sessionId: string): Promise<void> {
    const client = this.requireClient();
    await client.delete(`/session/${encodeURIComponent(sessionId)}`);
    const existing = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    await existing?.close();
  }

  override async getQuota(): Promise<EngineQuota | undefined> {
    if (this.client) {
      try {
        const payload = await this.client.get<unknown>(
          '/experimental/usage/limits',
        );
        return parseOpenCodeUsagePayload(payload);
      } catch {
        // Fall through to native CLI/HTTP lookup.
      }
    }
    return this.native?.getQuota?.(this.nativeContext());
  }

  override async revertSession(
    sessionId: string,
    messageId: string,
    cwd: string,
  ): Promise<void> {
    if (!this.client) {
      await this.native?.revertSession?.(
        this.nativeContext(),
        sessionId,
        messageId,
        cwd,
      );
      return;
    }

    const encoded = encodeURIComponent(sessionId);
    await this.client.post(`/session/${encoded}/revert/stage`, {
      messageID: messageId,
    });
    try {
      await this.client.post(`/session/${encoded}/revert/commit`);
    } catch (error) {
      await this.client.delete(`/session/${encoded}/revert`).catch(() => {});
      throw error;
    }
  }

  override async compactSession(
    sessionId: string,
    cwd: string,
    options?: EngineCompactOptions,
  ): Promise<EngineCompactResult> {
    if (!this.client) {
      const result = await this.native?.compactSession?.(
        this.nativeContext(),
        sessionId,
        cwd,
        options,
      );
      return result ?? {};
    }

    const encoded = encodeURIComponent(sessionId);
    const payload: Record<string, string> = {};
    if (options?.modelId && options.modelId.includes('/')) {
      const slash = options.modelId.indexOf('/');
      payload['providerID'] = options.modelId.slice(0, slash);
      payload['modelID'] = options.modelId.slice(slash + 1);
    }
    const response = await this.client.post<Record<string, unknown>>(
      `/session/${encoded}/summarize`,
      payload,
    );
    const summary =
      typeof response?.['summary'] === 'string'
        ? response['summary'].trim()
        : undefined;
    return summary ? { summary } : {};
  }

  override getTuiActions(): EngineTuiAction[] {
    const command = this.executableCommand;
    return [
      {
        id: 'stats',
        label: 'OpenCode usage stats',
        description: 'Show shareable usage statistics in terminal modal',
        slashCommand: 'stats',
        command,
        args: ['stats'],
      },
      {
        id: 'interactive',
        label: 'OpenCode TUI',
        description: 'Open interactive OpenCode CLI in a modal',
        command,
      },
      {
        id: 'auth',
        label: 'OpenCode auth',
        description: 'Manage integrations and credentials',
        slashCommand: 'auth',
        command,
        args: ['auth'],
      },
      {
        id: 'mcp',
        label: 'OpenCode MCP',
        description: 'Manage MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp'],
      },
    ];
  }

  protected override handleRestEvent(event: RestSseEvent): void {
    const sessionId =
      asString(event.data['sessionID']) ?? asString(event.data['sessionId']);
    if (!sessionId) {
      return;
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      return;
    }

    const type = event.type.replace(/^session\.next\./, 'session.');
    switch (type) {
      case 'session.text.delta': {
        const delta = asString(event.data['delta']);
        if (delta) {
          session.dispatchUpdate({
            sessionUpdate: 'agent_message_chunk',
            text: delta,
          });
        }
        return;
      }

      case 'session.reasoning.delta': {
        const delta = asString(event.data['delta']);
        if (delta) {
          session.dispatchUpdate({
            sessionUpdate: 'agent_thought_chunk',
            text: delta,
          });
        }
        return;
      }

      case 'session.tool.called':
      case 'session.tool.input.started': {
        const toolCallId =
          asString(event.data['callID']) ??
          asString(event.data['id']) ??
          'tool';
        const title =
          asString(event.data['tool']) ?? asString(event.data['name']);
        session.dispatchUpdate({
          sessionUpdate: 'tool_call',
          toolCallId,
          ...(title ? { title } : {}),
          ...(event.data['input'] !== undefined
            ? { rawInput: event.data['input'] }
            : {}),
          status: 'in_progress',
        });
        return;
      }

      case 'session.tool.success':
      case 'session.tool.error': {
        const toolCallId =
          asString(event.data['callID']) ??
          asString(event.data['id']) ??
          'tool';
        const output =
          asString(event.data['output']) ?? asString(event.data['error']);
        session.dispatchUpdate({
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: type === 'session.tool.error' ? 'failed' : 'completed',
          ...(output ? { content: [{ type: 'text', text: output }] } : {}),
        });
        return;
      }

      case 'session.step.ended': {
        const tokens = asRecord(event.data['tokens']);
        if (tokens) {
          session.dispatchUpdate({
            sessionUpdate: 'usage_update',
            usage: tokens,
          });
        }
        return;
      }

      case 'session.execution.succeeded':
      case 'session.idle': {
        session.settlePrompt();
        return;
      }

      case 'session.execution.failed': {
        const message =
          asString(event.data['error']) ??
          asString(asRecord(event.data['error'])?.['message']) ??
          'OpenCode execution failed';
        session.settlePrompt(new Error(message));
        return;
      }

      default:
        return;
    }
  }

  private async buildSession(
    sessionId: string,
    cwd: string,
    info?: RestSessionInfo,
  ): Promise<RestSession> {
    const client = this.requireClient();
    const [models, modes] = await Promise.all([
      this.fetchServerModels(),
      this.fetchServerModes(),
    ]);

    const currentModelId =
      info?.model?.id && info.model.providerID
        ? `${info.model.providerID}/${info.model.id}`
        : info?.model?.id ?? models[0]?.id;
    const currentModeId = info?.agent ?? modes[0]?.id;

    const session = new RestSession(
      sessionId,
      cwd,
      this,
      {
        sendPrompt: async (id, text, options) => {
          const parts = buildOpenCodePromptParts(text, options);
          await client.post(`/session/${encodeURIComponent(id)}/prompt`, {
            parts,
          });
        },
        abort: async (id) => {
          await client.post(`/session/${encodeURIComponent(id)}/interrupt`);
        },
        setModel: async (id, modelId) => {
          const slash = modelId.indexOf('/');
          const model =
            slash !== -1
              ? {
                  providerID: modelId.slice(0, slash),
                  id: modelId.slice(slash + 1),
                }
              : { id: modelId };
          await client.post(`/session/${encodeURIComponent(id)}/model`, {
            model,
          });
        },
        setMode: async (id, modeId) => {
          await client.post(`/session/${encodeURIComponent(id)}/agent`, {
            agent: modeId,
          });
        },
        onEngineEvent: (event) => this.emitEvent(event),
        onClose: () => {
          this.sessions.delete(sessionId);
        },
      },
      {
        models,
        currentModelId,
        modes,
        currentModeId,
      },
    );

    this.enrichSessionModels(session);
    this.sessions.set(sessionId, session);
    return session;
  }

  private async fetchServerModels(): Promise<EngineModelOption[]> {
    try {
      const raw = await this.requireClient().get<unknown>('/provider');
      return extractServerModels(raw);
    } catch {
      return [];
    }
  }

  private async fetchServerModes(): Promise<EngineModelOption[]> {
    try {
      const raw = await this.requireClient().get<unknown>('/agent');
      if (!Array.isArray(raw)) return [];
      const modes: EngineModelOption[] = [];
      for (const item of raw) {
        const rec = asRecord(item);
        const id = asString(rec?.['name']) ?? asString(rec?.['id']);
        if (!id) continue;
        modes.push({
          id,
          name: asString(rec?.['title']) ?? id,
          ...(asString(rec?.['description'])
            ? { description: asString(rec?.['description']) }
            : {}),
        });
      }
      return modes;
    } catch {
      return [];
    }
  }
}

function buildOpenCodePromptParts(
  text: string,
  options?: EnginePromptOptions,
): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = [];
  for (const img of options?.images ?? []) {
    parts.push({
      type: 'file',
      mime: img.mimeType,
      url: `data:${img.mimeType};base64,${img.data}`,
    });
  }
  for (const item of options?.media ?? []) {
    if (item.kind === 'image') {
      parts.push({
        type: 'file',
        mime: item.mimeType,
        url: `data:${item.mimeType};base64,${item.data}`,
      });
    }
  }
  if (text || parts.length === 0) {
    parts.push({ type: 'text', text });
  }
  return parts;
}

function extractServerModels(raw: unknown): EngineModelOption[] {
  const out: EngineModelOption[] = [];
  const providers = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw['providers'])
      ? raw['providers']
      : [];

  for (const item of providers) {
    const provider = asRecord(item);
    const providerId = asString(provider?.['id']);
    const models = provider?.['models'];
    if (!providerId || !models) continue;

    const entries = Array.isArray(models)
      ? models
      : isRecord(models)
        ? Object.values(models)
        : [];
    for (const rawModel of entries) {
      const m = asRecord(rawModel);
      const id = asString(m?.['id']);
      if (!id) continue;
      const fullId = id.includes('/') ? id : `${providerId}/${id}`;
      out.push({
        id: fullId,
        name: asString(m?.['name']) ?? id,
        provider: providerId,
      });
    }
  }
  return out;
}

function basicAuthHeader(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

function waitForServerAnnouncement(
  child: ChildProcess,
  bin: string,
  timeoutMs: number,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let output = '';
    let settled = false;

    const finish = (error?: Error, address?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeListener('data', onData);
      child.stderr?.removeListener('data', onData);
      child.removeListener('error', onError);
      child.removeListener('exit', onExit);
      if (error) reject(error);
      else if (address) resolve(address);
    };

    const onData = (chunk: Buffer | string): void => {
      output += chunk.toString();
      const match = /server listening on\s+(https?:\/\/\S+)/.exec(output);
      if (match?.[1]) {
        finish(undefined, match[1].replace(/\/+$/, ''));
      }
    };
    const onError = (error: Error): void => finish(error);
    const onExit = (code: number | null): void => {
      finish(
        new Error(
          `${bin} serve exited (code=${code ?? 'null'}) before announcing its address`,
        ),
      );
    };
    const timer = setTimeout(() => {
      finish(
        new Error(
          `${bin} serve did not announce its address within ${Math.round(timeoutMs / 1000)}s`,
        ),
      );
    }, timeoutMs);

    child.stdout?.on('data', onData);
    child.stderr?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.killed || child.exitCode !== null) {
    return;
  }
  child.kill('SIGTERM');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}
