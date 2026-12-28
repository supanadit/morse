import { join } from 'node:path';
import type {
  EngineEvent,
  EngineModelOption,
  EngineSessionSummary,
} from '@morse/core';
import type { EngineTuiAction } from '@morse/protocol';
import { execCliFile } from '../transport/spawn-cli.js';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineNativeContext,
} from './adapter.js';
import { asArray, asObject, asPositiveNumber, asString } from './shared/json.js';

const OPENCLAW_CLI_TIMEOUT_MS = 15_000;
const OPENCLAW_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_LIMIT = 5_000;

export interface OpenClawModelsCatalog {
  models: EngineModelOption[];
  currentModelId?: string;
}

/**
 * Parses `openclaw models list --json` output into normalized
 * {@link EngineModelOption}s and identifies the default model from `tags`.
 */
export function parseOpenClawModelsOutput(
  stdout: string,
): OpenClawModelsCatalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { models: [] };
  }

  const root = asObject(parsed);
  const rawList = Array.isArray(parsed)
    ? parsed
    : (asArray(root?.['models']) ?? []);

  const models: EngineModelOption[] = [];
  const seen = new Set<string>();
  let defaultModelId: string | undefined;

  for (const item of rawList) {
    const raw = asObject(item);
    if (!raw) continue;
    if (raw['available'] === false) continue;

    const id = asString(raw['key']) ?? asString(raw['id']);
    if (!id || seen.has(id)) continue;
    seen.add(id);

    const slash = id.indexOf('/');
    const provider = slash > 0 ? id.slice(0, slash) : undefined;
    const rawName = asString(raw['name']);
    const name = rawName ?? id;
    const contextWindow = asPositiveNumber(raw['contextWindow']);
    const input = asString(raw['input']);
    const capabilities = input
      ? input
          .split('+')
          .map((part) => part.trim())
          .filter(Boolean)
      : undefined;
    const tags = asArray(raw['tags']);
    if (!defaultModelId && tags?.includes('default')) {
      defaultModelId = id;
    }

    models.push({
      id,
      name,
      ...(provider ? { provider } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(capabilities?.length ? { capabilities } : {}),
    });
  }

  const currentModelId = defaultModelId ?? models[0]?.id;
  return {
    models,
    ...(currentModelId ? { currentModelId } : {}),
  };
}

const OPENCLAW_ACP_BRIDGE_KEY_RE = /^(?:agent:[^:\s]+:)?acp-bridge:(.+)$/i;
const OPENCLAW_CWD_PREFIX_RE =
  /^\[Working directory:[^\]]*\](?:(?:\r?\n){1,2}|[ \t]*$)/i;
const OPENCLAW_CWD_TITLE_PREFIX_RE = /^\[Working directory:[^\]]*\]\s*/i;

export function normalizeOpenClawSessionKey(sessionId: string): string {
  const trimmed = sessionId.trim();
  if (
    !trimmed ||
    trimmed.startsWith('agent:') ||
    trimmed.startsWith('acp-bridge:')
  ) {
    return trimmed;
  }
  return `acp-bridge:${trimmed}`;
}

/**
 * Normalizes OpenClaw ACP bridge session keys (`agent:<agent>:acp-bridge:<id>`
 * and `acp-bridge:<id>`) to their bare session id so `session/new` UUIDs and
 * `session/list` Gateway keys resolve to the same Morse session.
 */
export function extractOpenClawSessionIdentity(
  sessionId: string,
): string | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return undefined;
  }
  const match = OPENCLAW_ACP_BRIDGE_KEY_RE.exec(trimmed);
  if (match?.[1]) {
    const bare = match[1].trim();
    return bare || undefined;
  }
  return trimmed;
}

/**
 * Strips the leading `[Working directory: ...]` header that `openclaw acp`
 * prepends to user prompts before forwarding to the Gateway.
 */
export function stripOpenClawWorkingDirPrefix(text: string): string {
  return text.replace(OPENCLAW_CWD_PREFIX_RE, '');
}

/**
 * Cleans OpenClaw session titles reported by `session/list`: drops fallback
 * titles that merely echo the raw Gateway session key and strips any leading
 * `[Working directory: ...]` prefix.
 */
export function sanitizeOpenClawSessionTitle(
  title: string | undefined,
  rawSessionId: string,
): string | undefined {
  const trimmed = title?.trim();
  if (!trimmed) {
    return undefined;
  }
  if (
    trimmed === rawSessionId.trim() ||
    OPENCLAW_ACP_BRIDGE_KEY_RE.test(trimmed)
  ) {
    return undefined;
  }
  const stripped = trimmed.replace(OPENCLAW_CWD_TITLE_PREFIX_RE, '').trim();
  return stripped || undefined;
}

/**
 * Strips `openclaw acp`'s injected `[Working directory: ...]` prefix from the
 * start of each replayed user turn in `session/load` replay events.
 */
export function sanitizeOpenClawReplayEvents(
  events: readonly EngineEvent[],
): EngineEvent[] {
  let atUserTurnStart = true;
  return events.map((event) => {
    const payload = asObject(event.payload);
    if (!payload) {
      return event;
    }
    const kind = asString(payload['sessionUpdate']) ?? asString(payload['type']);
    if (kind !== 'user_message_chunk') {
      atUserTurnStart = true;
      return event;
    }
    if (!atUserTurnStart) {
      return event;
    }

    if (typeof payload['text'] === 'string') {
      const cleaned = stripOpenClawWorkingDirPrefix(payload['text']);
      atUserTurnStart = cleaned.length === 0;
      if (cleaned === payload['text']) {
        return event;
      }
      return {
        ...event,
        payload: { ...payload, text: cleaned },
      };
    }

    const content = asObject(payload['content']);
    if (content && typeof content['text'] === 'string') {
      const cleaned = stripOpenClawWorkingDirPrefix(content['text']);
      atUserTurnStart = cleaned.length === 0;
      if (cleaned === content['text']) {
        return event;
      }
      return {
        ...event,
        payload: {
          ...payload,
          content: { ...content, text: cleaned },
        },
      };
    }

    return event;
  });
}

export interface OpenClawGatewaySession {
  key: string;
  derivedTitle?: string;
  displayName?: string;
  label?: string;
  spawnedCwd?: string;
  spawnedWorkspaceDir?: string;
  updatedAt?: number;
  hasMessages?: boolean;
  parentSessionKey?: string;
  spawnedBy?: string;
  subagentRole?: string;
}

/**
 * Parses `openclaw gateway call sessions.list --json` output into raw Gateway
 * session rows, preserving `hasMessages` so blank placeholder sessions (e.g.
 * abandoned ACP `session/new` probes) can be excluded from reconcile.
 */
export function parseOpenClawGatewaySessionsOutput(
  stdout: string,
): OpenClawGatewaySession[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }

  const root = asObject(parsed);
  const rawList = Array.isArray(parsed)
    ? parsed
    : (asArray(root?.['sessions']) ?? []);

  const sessions: OpenClawGatewaySession[] = [];
  for (const item of rawList) {
    const raw = asObject(item);
    if (!raw) continue;
    const key = asString(raw['key'])?.trim();
    if (!key) continue;

    const derivedTitle = asString(raw['derivedTitle'])?.trim();
    const displayName = asString(raw['displayName'])?.trim();
    const label = asString(raw['label'])?.trim();
    const spawnedCwd = asString(raw['spawnedCwd'])?.trim();
    const spawnedWorkspaceDir = asString(raw['spawnedWorkspaceDir'])?.trim();
    const parentSessionKey = asString(raw['parentSessionKey'])?.trim();
    const spawnedBy = asString(raw['spawnedBy'])?.trim();
    const subagentRole = asString(raw['subagentRole'])?.trim();
    const updatedAt = raw['updatedAt'];
    const hasMessages = raw['hasMessages'];

    sessions.push({
      key,
      ...(derivedTitle ? { derivedTitle } : {}),
      ...(displayName ? { displayName } : {}),
      ...(label ? { label } : {}),
      ...(spawnedCwd ? { spawnedCwd } : {}),
      ...(spawnedWorkspaceDir ? { spawnedWorkspaceDir } : {}),
      ...(typeof updatedAt === 'number' && Number.isFinite(updatedAt)
        ? { updatedAt }
        : {}),
      ...(typeof hasMessages === 'boolean' ? { hasMessages } : {}),
      ...(parentSessionKey ? { parentSessionKey } : {}),
      ...(spawnedBy ? { spawnedBy } : {}),
      ...(subagentRole ? { subagentRole } : {}),
    });
  }
  return sessions;
}

/**
 * Projects a Gateway session row into an {@link EngineSessionSummary},
 * skipping blank placeholder sessions that never received messages and
 * normalizing ACP bridge keys to their bare session id.
 */
export function openClawGatewaySessionToSummary(
  row: OpenClawGatewaySession,
): EngineSessionSummary | undefined {
  if (row.hasMessages === false) {
    return undefined;
  }
  const sessionId = extractOpenClawSessionIdentity(row.key);
  if (!sessionId) {
    return undefined;
  }
  const rawTitle = row.derivedTitle ?? row.displayName ?? row.label;
  const title = rawTitle
    ? sanitizeOpenClawSessionTitle(rawTitle, row.key)
    : undefined;
  const cwd = row.spawnedCwd ?? row.spawnedWorkspaceDir ?? '';
  const updatedAt =
    row.updatedAt !== undefined
      ? new Date(row.updatedAt).toISOString()
      : undefined;
  const parentKey = row.parentSessionKey ?? row.spawnedBy;
  const parentSessionId = parentKey
    ? extractOpenClawSessionIdentity(parentKey)
    : undefined;
  const subagent = row.subagentRole !== undefined || row.spawnedBy !== undefined;
  return {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(subagent ? { subagent: true } : {}),
  };
}

export function resolveOpenClawStateDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const customStateDir = env['OPENCLAW_STATE_DIR']?.trim();
  if (customStateDir) {
    return customStateDir;
  }
  const customHome = env['OPENCLAW_HOME']?.trim();
  const baseHome = customHome || resolveHomeDir(env);
  return join(baseHome, '.openclaw');
}

export class OpenClawNative extends EngineNative {
  readonly engineId = 'openclaw';

  override resolveConfigDirs(
    env: NodeJS.ProcessEnv = process.env,
  ): EngineConfigLocations {
    const stateDir = resolveOpenClawStateDir(env);
    return {
      configDirs: [stateDir],
      dataDirs: [stateDir],
    };
  }

  async fetchModels(
    context: EngineNativeContext,
  ): Promise<OpenClawModelsCatalog> {
    const { stdout } = await execCliFile(
      context.command,
      ['models', 'list', '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    return parseOpenClawModelsOutput(stdout);
  }

  async setSessionModel(
    context: EngineNativeContext,
    sessionId: string,
    modelId: string,
  ): Promise<void> {
    const key = normalizeOpenClawSessionKey(sessionId);
    const params = JSON.stringify({ key, model: modelId });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.patch', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    try {
      const parsed = asObject(JSON.parse(stdout));
      if (parsed && parsed['ok'] === false) {
        const reason = asString(parsed['error']) ?? 'unknown error';
        throw new Error(`OpenClaw failed to set model: ${reason}`);
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        return;
      }
      throw error;
    }
  }

  /**
   * Lists Gateway sessions with `hasMessages` metadata, enabling reconcile to
   * skip blank placeholder sessions that never received any messages.
   */
  async listGatewaySessions(
    context: EngineNativeContext,
  ): Promise<EngineSessionSummary[]> {
    const params = JSON.stringify({ limit: OPENCLAW_GATEWAY_LIST_LIMIT });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.list', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_GATEWAY_LIST_MAX_BUFFER_BYTES,
      },
    );
    const summaries: EngineSessionSummary[] = [];
    for (const row of parseOpenClawGatewaySessionsOutput(stdout)) {
      const summary = openClawGatewaySessionToSummary(row);
      if (summary) {
        summaries.push(summary);
      }
    }
    return summaries;
  }

  /**
   * Permanently deletes a Gateway session by key. Used to clean up throwaway
   * model-probe sessions and to honour Morse session deletions.
   */
  async deleteSession(
    context: EngineNativeContext,
    sessionId: string,
  ): Promise<void> {
    const key = normalizeOpenClawSessionKey(sessionId);
    const params = JSON.stringify({ key, deleteTranscript: true });
    const { stdout } = await execCliFile(
      context.command,
      ['gateway', 'call', 'sessions.delete', '--params', params, '--json'],
      {
        env: context.env,
        timeout: OPENCLAW_CLI_TIMEOUT_MS,
        maxBuffer: OPENCLAW_CLI_MAX_BUFFER_BYTES,
      },
    );
    try {
      const parsed = asObject(JSON.parse(stdout));
      if (parsed && parsed['ok'] === false) {
        const reason = asString(parsed['error']) ?? 'unknown error';
        throw new Error(`OpenClaw failed to delete session: ${reason}`);
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        return;
      }
      throw error;
    }
  }

  override getTuiActions(context: EngineNativeContext): EngineTuiAction[] {
    const command = context.command;
    return [
      {
        id: 'interactive',
        label: 'OpenClaw TUI',
        description: 'Open interactive OpenClaw terminal UI in a modal',
        command,
        args: ['tui'],
      },
      {
        id: 'onboard',
        label: 'OpenClaw Onboard',
        description: 'Run guided setup for OpenClaw auth, models, and Gateway',
        slashCommand: 'onboard',
        command,
        args: ['onboard'],
      },
      {
        id: 'auth',
        label: 'OpenClaw Auth',
        description: 'Manage OpenClaw model credentials in terminal',
        slashCommand: 'auth',
        command,
        args: ['models', 'auth'],
      },
      {
        id: 'mcp',
        label: 'OpenClaw MCP',
        description: 'List configured OpenClaw MCP servers',
        slashCommand: 'mcp',
        command,
        args: ['mcp', 'list'],
      },
    ];
  }
}
