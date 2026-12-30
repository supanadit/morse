import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdDecompressSync } from 'node:zlib';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  type EngineEvent,
  type EngineModelOption,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionSummary,
  formatToolTitle,
} from '@morse/core';
import type {
  EngineTuiAction,
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
  SessionUsage,
} from '@morse/protocol';
import { execCliFile } from '../transport/spawn-cli.js';
import {
  EngineNative,
  resolveHomeDir,
  type EngineConfigLocations,
  type EngineNativeContext,
} from './adapter.js';
import {
  asArray,
  asFiniteNumber,
  asObject,
  asPositiveNumber,
  asString,
} from './shared/json.js';
import {
  formatToolInput,
  summarizeText,
  summarizeToolInput,
} from './shared/transcript.js';

const OPENCLAW_CLI_TIMEOUT_MS = 15_000;
const OPENCLAW_CLI_MAX_BUFFER_BYTES = 2 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_MAX_BUFFER_BYTES = 16 * 1024 * 1024;
const OPENCLAW_GATEWAY_LIST_LIMIT = 5_000;
const OPENCLAW_NESTED_TOOL_CUSTOM_TYPE = 'openclaw.nested-tool.v1';
const OPENCLAW_SYNTHETIC_ASSISTANT_MODELS = new Set([
  'delivery-mirror',
  'automation-result',
]);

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

export interface OpenClawSessionHistoryOptions {
  streaming?: boolean;
  modelProvider?: string;
  model?: string;
  childSubagents?: SessionBackgroundTask[];
}

const OPENCLAW_BG_EXEC_OUTPUT_RE =
  /command still running|running in background|backgrounded|still running/i;
const OPENCLAW_WAKE_EXIT_RE = /\bcode\s+(-?\d+)\b/i;

export function buildOpenClawSessionHistoryFromEvents(
  events: readonly unknown[],
  options: OpenClawSessionHistoryOptions = {},
): EngineSessionHistory | undefined {
  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let currentModelId = formatOpenClawModelId(
    options.modelProvider,
    options.model,
  );
  const toolStepById = new Map<string, SessionTraceStep>();
  const execMetaByCallId = new Map<
    string,
    { title: string; detail?: string; startedAt: string }
  >();
  const bgTasksById = new Map<string, SessionBackgroundTask>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let lastContextTokens: number | undefined;
  let hasUsage = false;
  let thoughtCount = 0;

  if (options.childSubagents) {
    for (const sub of options.childSubagents) {
      bgTasksById.set(sub.id, { ...sub });
    }
  }

  const ensureAssistant = (
    createdAt: string,
    id: string,
  ): SessionMessage => {
    if (currentAssistant) {
      return currentAssistant;
    }
    const created: SessionMessage = {
      id,
      role: 'assistant',
      text: '',
      ...(currentModelId ? { model: currentModelId } : {}),
      createdAt,
    };
    currentAssistant = created;
    messages.push(created);
    return created;
  };

  const appendSystemNotice = (
    text: string,
    id: string,
    createdAt: string,
    systemKind: 'mirror' | 'error' | 'wake',
  ): void => {
    const trimmed = text.trim();
    if (!trimmed) {
      return;
    }
    messages.push({
      id,
      role: 'system',
      systemKind,
      text: trimmed,
      createdAt,
    });
    currentAssistant = undefined;
  };

  const appendThought = (
    assistant: SessionMessage,
    thought: string,
  ): void => {
    if (!thought.trim()) {
      return;
    }
    assistant.thinking = assistant.thinking
      ? `${assistant.thinking}\n\n${thought}`
      : thought;
    thoughtCount += 1;
    appendAssistantStepSegment(assistant, {
      id: `${assistant.id}-thought-${thoughtCount}`,
      kind: 'thought',
      title: 'Thinking',
      content: thought,
      preview: summarizeText(thought),
      status: 'completed',
    });
  };

  const addToolStep = (
    assistant: SessionMessage,
    toolIdRaw: string | undefined,
    nameRaw: string | undefined,
    args: unknown,
    result?: { output?: string; failed?: boolean },
  ): SessionTraceStep => {
    const toolId =
      toolIdRaw?.trim() ||
      `${assistant.id}-tool-${assistant.steps?.length ?? 0}`;
    const existing = toolStepById.get(toolId);
    if (existing) {
      if (result?.output && result.output.length > 0) {
        existing.output = result.output;
      }
      if (result?.failed !== undefined) {
        existing.status = result.failed ? 'failed' : 'completed';
      }
      return existing;
    }
    const name = nameRaw?.trim() || 'Tool';
    const input = formatToolInput(args);
    const preview = summarizeToolInput(args);
    const step: SessionTraceStep = {
      id: toolId,
      kind: 'tool',
      title: formatToolTitle(name),
      ...(preview ? { preview } : {}),
      ...(input ? { input } : {}),
      ...(result?.output && result.output.length > 0
        ? { output: result.output }
        : {}),
      status:
        result?.failed !== undefined
          ? result.failed
            ? 'failed'
            : 'completed'
          : options.streaming
            ? 'running'
            : 'completed',
    };
    toolStepById.set(toolId, step);
    appendAssistantStepSegment(assistant, step);
    return step;
  };

  const applyToolResult = (message: Record<string, unknown>): void => {
    const toolCallId =
      asString(message['toolCallId']) ??
      asString(message['tool_use_id']) ??
      asString(message['id']);
    if (!toolCallId) {
      return;
    }
    const step = toolStepById.get(toolCallId);
    if (!step) {
      return;
    }
    const output = extractOpenClawTextContent(message['content']);
    if (output !== undefined && output.length > 0) {
      step.output = output;
    }
    const isError =
      message['isError'] === true || message['is_error'] === true;
    step.status = isError ? 'failed' : 'completed';

    const execMeta = execMetaByCallId.get(toolCallId);
    if (execMeta && !isError && output && OPENCLAW_BG_EXEC_OUTPUT_RE.test(output)) {
      bgTasksById.set(toolCallId, {
        id: `openclaw-proc-${toolCallId}`,
        kind: 'process',
        title: execMeta.title,
        ...(execMeta.detail ? { detail: execMeta.detail } : {}),
        status: 'running',
        startedAt: execMeta.startedAt,
        engineTaskId: toolCallId,
        currentActivity: 'Running in background…',
      });
    }
  };

  for (let index = 0; index < events.length; index += 1) {
    const event = asObject(events[index]);
    if (!event) {
      continue;
    }
    const eventType = asString(event['type']);
    if (eventType === 'model_change') {
      const modelId = asString(event['modelId']) ?? asString(event['model']);
      const combined = formatOpenClawModelId(
        asString(event['provider']),
        modelId,
      );
      if (combined) {
        currentModelId = combined;
      }
      continue;
    }
    if (eventType === 'custom_message') {
      const customType = asString(event['customType']);
      if (customType === 'openclaw.sessions_yield') {
        const yieldText = asString(event['content'])?.trim();
        const yieldCreatedAt =
          openClawTimestampToIso(event['timestamp']) ??
          new Date(0).toISOString();
        const runningProcess = [...bgTasksById.values()].find(
          (t) => t.kind === 'process' && t.status === 'running',
        );
        if (runningProcess) {
          if (yieldText) {
            runningProcess.currentActivity = yieldText;
          }
        } else {
          const yieldId = asString(event['id']) ?? `openclaw-yield-${index}`;
          bgTasksById.set(yieldId, {
            id: yieldId,
            kind: 'process',
            title: yieldText || 'Waiting on background process',
            status: 'running',
            startedAt: yieldCreatedAt,
            currentActivity: 'Waiting for background completion…',
          });
        }
        continue;
      }
      if (
        customType === 'run-failed-before-reply' &&
        event['display'] !== false
      ) {
        const content = asString(event['content'])?.trim() ?? '';
        const details = asObject(event['details']);
        const detailError = asString(details?.['error'])?.trim();
        const text =
          content && detailError && detailError !== content
            ? `${content}\n\n${detailError}`
            : content || detailError || '';
        appendSystemNotice(
          text,
          asString(event['id']) ?? `openclaw-failure-${index}`,
          openClawTimestampToIso(event['timestamp']) ??
            new Date(0).toISOString(),
          'error',
        );
      }
      continue;
    }
    if (eventType !== 'message') {
      continue;
    }
    const message = asObject(event['message']);
    if (!message) {
      continue;
    }
    const role = asString(message['role']);
    const rawEventId =
      asString(event['id']) ??
      asString(asObject(message['__openclaw'])?.['id']);
    const createdAt =
      openClawTimestampToIso(message['timestamp']) ??
      openClawTimestampToIso(event['timestamp']) ??
      new Date(0).toISOString();

    if (role === 'user') {
      const provenance = asObject(message['provenance']);
      const provenanceKind = asString(provenance?.['kind']);
      if (provenanceKind && provenanceKind !== 'external_user') {
        const wakeText = extractOpenClawTextContent(message['content']) ?? '';
        const exitMatch = OPENCLAW_WAKE_EXIT_RE.exec(wakeText);
        const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
        for (const task of bgTasksById.values()) {
          if (task.kind === 'process' && task.status === 'running') {
            task.status =
              exitCode !== undefined && exitCode !== 0 ? 'failed' : 'completed';
            task.completedAt = createdAt;
            if (exitCode !== undefined) {
              task.exitCode = exitCode;
            }
            task.currentActivity = undefined;
          }
        }
        continue;
      }
      const rawText = extractOpenClawTextContent(message['content']);
      if (rawText === undefined) {
        continue;
      }
      const text = stripOpenClawWorkingDirPrefix(rawText).trim();
      if (!text) {
        continue;
      }
      currentAssistant = undefined;
      messages.push({
        id: rawEventId ?? `openclaw-user-${index}`,
        role: 'user',
        text,
        createdAt,
      });
      continue;
    }

    if (role === 'assistant') {
      const synthetic =
        asObject(message['openclawDeliveryMirror']) !== undefined ||
        (asString(message['provider']) === 'openclaw' &&
          OPENCLAW_SYNTHETIC_ASSISTANT_MODELS.has(
            asString(message['model']) ?? '',
          ));
      if (synthetic) {
        appendSystemNotice(
          extractOpenClawTextContent(message['content']) ?? '',
          rawEventId ?? `openclaw-notice-${index}`,
          createdAt,
          'mirror',
        );
        continue;
      }
      const combined = formatOpenClawModelId(
        asString(message['provider']),
        asString(message['model']),
      );
      if (combined) {
        currentModelId = combined;
      }
      const usage = asObject(message['usage']);
      if (usage) {
        const input = asFiniteNumber(usage['input']);
        const output = asFiniteNumber(usage['output']);
        const reasoning = asFiniteNumber(usage['reasoningTokens']);
        const cacheRead = asFiniteNumber(usage['cacheRead']);
        const cacheWrite = asFiniteNumber(usage['cacheWrite']);
        const contextUsage = asObject(usage['contextUsage']);
        const total =
          asFiniteNumber(usage['totalTokens']) ??
          asFiniteNumber(contextUsage?.['totalTokens']);
        if (
          input !== undefined ||
          output !== undefined ||
          reasoning !== undefined ||
          cacheRead !== undefined ||
          cacheWrite !== undefined ||
          total !== undefined
        ) {
          hasUsage = true;
          if (input !== undefined) totalInput += input;
          if (output !== undefined) totalOutput += output;
          if (reasoning !== undefined) totalReasoning += reasoning;
          if (cacheRead !== undefined) totalCacheRead += cacheRead;
          if (cacheWrite !== undefined) totalCacheWrite += cacheWrite;
          if (total !== undefined) lastContextTokens = total;
        }
      }

      const content = message['content'];
      if (typeof content === 'string') {
        if (content.length > 0) {
          const assistant = ensureAssistant(
            createdAt,
            rawEventId ?? `openclaw-assistant-${index}`,
          );
          appendAssistantTextSegment(assistant, content);
        }
        continue;
      }
      const blocks = asArray(content);
      if (!blocks) {
        continue;
      }
      for (let blockIndex = 0; blockIndex < blocks.length; blockIndex += 1) {
        const block = asObject(blocks[blockIndex]);
        if (!block) {
          continue;
        }
        const blockType = asString(block['type']);
        if (blockType === 'thinking') {
          const thought =
            typeof block['thinking'] === 'string'
              ? block['thinking']
              : typeof block['text'] === 'string'
                ? block['text']
                : '';
          if (!thought.trim()) {
            continue;
          }
          const assistant = ensureAssistant(
            createdAt,
            rawEventId ?? `openclaw-assistant-${index}`,
          );
          appendThought(assistant, thought);
          continue;
        }
        if (blockType === 'text') {
          const text =
            typeof block['text'] === 'string' ? block['text'] : '';
          if (!text) {
            continue;
          }
          const assistant = ensureAssistant(
            createdAt,
            rawEventId ?? `openclaw-assistant-${index}`,
          );
          appendAssistantTextSegment(assistant, text);
          continue;
        }
        if (
          blockType === 'toolCall' ||
          blockType === 'tool_call' ||
          blockType === 'tool_use'
        ) {
          const assistant = ensureAssistant(
            createdAt,
            rawEventId ?? `openclaw-assistant-${index}`,
          );
          const toolId =
            asString(block['id']) ??
            asString(block['toolCallId']) ??
            `${assistant.id}-tool-${assistant.steps?.length ?? 0}`;
          const toolName =
            asString(block['name']) ?? asString(block['toolName']);
          const rawArgs =
            block['arguments'] ?? block['input'] ?? block['rawInput'];
          addToolStep(assistant, toolId, toolName, rawArgs);
          const lowerTool = toolName?.toLowerCase() ?? '';
          if (
            lowerTool === 'exec' ||
            lowerTool === 'bash' ||
            lowerTool === 'shell'
          ) {
            const argsObj = asObject(rawArgs);
            const cmd = asString(argsObj?.['command'])?.trim();
            const label =
              asString(argsObj?.['title'])?.trim() ??
              (cmd ? summarizeText(cmd) : undefined) ??
              'Background exec';
            execMetaByCallId.set(toolId, {
              title: label,
              ...(cmd ? { detail: cmd } : {}),
              startedAt: createdAt,
            });
          } else if (lowerTool === 'sessions_yield') {
            const argsObj = asObject(rawArgs);
            const ack = asString(argsObj?.['acknowledgment'])?.trim();
            const runningProcess = [...bgTasksById.values()].find(
              (t) => t.kind === 'process' && t.status === 'running',
            );
            if (runningProcess) {
              if (ack) runningProcess.currentActivity = ack;
            } else {
              bgTasksById.set(toolId, {
                id: `openclaw-yield-${toolId}`,
                kind: 'process',
                title: ack || 'Waiting on background process',
                status: 'running',
                startedAt: createdAt,
                engineTaskId: toolId,
                currentActivity: 'Waiting for background completion…',
              });
            }
          }
        }
      }
      continue;
    }

    if (role === 'toolResult' || role === 'tool') {
      applyToolResult(message);
      continue;
    }

    if (role === 'custom') {
      const customType = asString(message['customType']);
      if (customType === 'openclaw:shell-approval-outcome') {
        const details = asObject(message['details']);
        const outcomeKind = asString(details?.['kind'])?.toLowerCase();
        if (outcomeKind === 'exited' || outcomeKind === 'killed') {
          const callId = asString(details?.['toolCallId']);
          const exitCode = asFiniteNumber(details?.['exitCode']);
          const target =
            (callId ? bgTasksById.get(callId) : undefined) ??
            [...bgTasksById.values()].find(
              (t) => t.kind === 'process' && t.status === 'running',
            );
          if (target) {
            target.status =
              outcomeKind === 'killed'
                ? 'killed'
                : exitCode !== undefined && exitCode !== 0
                  ? 'failed'
                  : 'completed';
            target.completedAt = createdAt;
            if (exitCode !== undefined) {
              target.exitCode = exitCode;
            }
            target.currentActivity = undefined;
          }
        }
        continue;
      }
      if (customType !== OPENCLAW_NESTED_TOOL_CUSTOM_TYPE) {
        continue;
      }
      const details = asObject(message['details']);
      if (!details) {
        continue;
      }
      const assistant = ensureAssistant(
        createdAt,
        rawEventId ?? `openclaw-assistant-${index}`,
      );
      const toolId =
        asString(details['toolCallId']) ??
        asString(details['parentToolCallId']) ??
        rawEventId ??
        `openclaw-tool-${index}`;
      const result = asObject(details['result']);
      const resultContent = result?.['content'];
      const output =
        resultContent !== undefined
          ? extractOpenClawTextContent(resultContent)
          : undefined;
      addToolStep(
        assistant,
        toolId,
        asString(details['toolName']),
        details['input'],
        {
          ...(output !== undefined && output.length > 0 ? { output } : {}),
          failed: details['isError'] === true,
        },
      );
    }
  }

  if (messages.length === 0) {
    return undefined;
  }

  const usage: Partial<SessionUsage> = {};
  if (hasUsage) {
    if (totalInput > 0) usage.inputTokens = totalInput;
    if (totalOutput > 0) usage.outputTokens = totalOutput;
    if (totalReasoning > 0) usage.reasoningTokens = totalReasoning;
    if (totalCacheRead > 0) usage.cacheReadTokens = totalCacheRead;
    if (totalCacheWrite > 0) usage.cacheWriteTokens = totalCacheWrite;
    if (lastContextTokens !== undefined && lastContextTokens > 0) {
      usage.contextTokens = lastContextTokens;
    }
  }

  const backgroundTasks = [...bgTasksById.values()];
  const runningBackgroundCount = backgroundTasks.filter(
    (t) => t.status === 'running',
  ).length;

  return {
    messages,
    ...(currentModelId ? { currentModelId } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
    ...(options.streaming !== undefined
      ? { streaming: options.streaming }
      : {}),
    ...(runningBackgroundCount > 0
      ? {
          backgroundActive: true,
          activeSubagents: runningBackgroundCount,
        }
      : {}),
    ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
  };
}

export function decodeOpenClawTranscriptEvent(row: {
  event_json?: string | null;
  event_zstd?: Uint8Array | null;
}): unknown | undefined {
  if (typeof row.event_json === 'string' && row.event_json.length > 0) {
    try {
      return JSON.parse(row.event_json) as unknown;
    } catch {
      return undefined;
    }
  }
  if (row.event_zstd && row.event_zstd.byteLength > 0) {
    try {
      return JSON.parse(
        zstdDecompressSync(row.event_zstd).toString('utf8'),
      ) as unknown;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function readOpenClawSessionHistoryFromDb(
  db: DatabaseSync,
  sessionId: string,
): EngineSessionHistory | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return undefined;
  }
  const bare = extractOpenClawSessionIdentity(trimmed) ?? trimmed;
  const exactKeys = [
    ...new Set([
      trimmed,
      normalizeOpenClawSessionKey(trimmed),
      `acp-bridge:${bare}`,
    ]),
  ];
  const sessionIdCandidates = [...new Set([trimmed, bare])];
  const keyPlaceholders = exactKeys.map(() => '?').join(', ');
  const sessionIdPlaceholders = sessionIdCandidates.map(() => '?').join(', ');
  const likePattern = `%:acp-bridge:${escapeSqlLike(bare)}`;
  const window = db
    .prepare(
      `SELECT session_id, session_key, status, model_provider, model
       FROM session_windows
       WHERE session_key IN (${keyPlaceholders})
          OR session_key LIKE ? ESCAPE '\\'
          OR session_id IN (${sessionIdPlaceholders})
       ORDER BY updated_at DESC
       LIMIT 1`,
    )
    .get(...exactKeys, likePattern, ...sessionIdCandidates) as
    | {
        session_id: string;
        session_key: string;
        status: string | null;
        model_provider: string | null;
        model: string | null;
      }
    | undefined;
  if (!window) {
    return undefined;
  }

  let rows = db
    .prepare(
      `SELECT te.event_json AS event_json, te.event_zstd AS event_zstd
       FROM session_transcript_active_events a
       JOIN transcript_events te
         ON te.session_id = a.session_id AND te.seq = a.event_seq
       WHERE a.session_id = ?
       ORDER BY a.active_position ASC`,
    )
    .all(window.session_id) as Array<{
    event_json: string | null;
    event_zstd: Uint8Array | null;
  }>;
  if (rows.length === 0) {
    rows = db
      .prepare(
        `SELECT event_json, event_zstd
         FROM transcript_events
         WHERE session_id = ?
         ORDER BY seq ASC`,
      )
      .all(window.session_id) as Array<{
      event_json: string | null;
      event_zstd: Uint8Array | null;
    }>;
  }
  if (rows.length === 0) {
    return undefined;
  }

  const events: unknown[] = [];
  for (const row of rows) {
    const event = decodeOpenClawTranscriptEvent(row);
    if (event !== undefined) {
      events.push(event);
    }
  }
  if (events.length === 0) {
    return undefined;
  }

  const childSubagents = readOpenClawChildSubagentsFromDb(
    db,
    window.session_key,
    window.session_id,
  );

  return buildOpenClawSessionHistoryFromEvents(events, {
    streaming: window.status === 'running',
    ...(window.model_provider
      ? { modelProvider: window.model_provider }
      : {}),
    ...(window.model ? { model: window.model } : {}),
    ...(childSubagents.length > 0 ? { childSubagents } : {}),
  });
}

function readOpenClawChildSubagentsFromDb(
  db: DatabaseSync,
  parentSessionKey: string,
  parentSessionId: string,
): SessionBackgroundTask[] {
  try {
    const cols = new Set(
      (
        db.prepare(`PRAGMA table_info(session_windows)`).all() as Array<{
          name: string;
        }>
      ).map((c) => c.name),
    );
    const parentCol = cols.has('parent_session_key')
      ? 'parent_session_key'
      : cols.has('spawned_by')
        ? 'spawned_by'
        : undefined;
    if (!parentCol) {
      return [];
    }
    const labelCol = cols.has('label')
      ? 'label'
      : cols.has('subagent_role')
        ? 'subagent_role'
        : undefined;
    const rows = db
      .prepare(
        `SELECT session_id, session_key, status, updated_at,
                ${labelCol ? `${labelCol} AS label` : `NULL AS label`}
         FROM session_windows
         WHERE ${parentCol} IN (?, ?)
         ORDER BY updated_at DESC
         LIMIT 30`,
      )
      .all(parentSessionKey, parentSessionId) as Array<{
      session_id: string;
      session_key: string;
      status: string | null;
      updated_at: number | null;
      label: string | null;
    }>;

    return rows.map((row) => {
      const bare =
        extractOpenClawSessionIdentity(row.session_key) ?? row.session_id;
      const rawStatus = (row.status ?? '').toLowerCase();
      const status: SessionBackgroundTask['status'] =
        rawStatus === 'running'
          ? 'running'
          : rawStatus === 'killed'
            ? 'killed'
            : rawStatus === 'failed' || rawStatus === 'timeout'
              ? 'failed'
              : 'completed';
      const ts = openClawTimestampToIso(row.updated_at);
      return {
        id: `openclaw-sub-${row.session_id}`,
        kind: 'subagent',
        title: row.label?.trim() || 'OpenClaw Subagent',
        status,
        ...(ts
          ? status === 'running'
            ? { startedAt: ts }
            : { completedAt: ts }
          : {}),
        childSessionId: deriveSessionId({ engine: 'openclaw', sessionId: bare }),
        engineTaskId: row.session_id,
      };
    });
  } catch {
    return [];
  }
}

export function readOpenClawSessionHistory(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineSessionHistory | undefined {
  const stateDir = resolveOpenClawStateDir(env);
  const agentsDir = join(stateDir, 'agents');
  if (!existsSync(agentsDir)) {
    return undefined;
  }
  let agentDirs: string[];
  try {
    agentDirs = readdirSync(agentsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) =>
        a === 'main' ? -1 : b === 'main' ? 1 : a.localeCompare(b),
      );
  } catch {
    return undefined;
  }
  for (const agentDir of agentDirs) {
    const dbPath = join(agentsDir, agentDir, 'agent', 'openclaw-agent.sqlite');
    if (!existsSync(dbPath)) {
      continue;
    }
    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        db.exec('PRAGMA busy_timeout = 250');
      } catch {
        // Ignore pragma failures on read-only handles.
      }
      const history = readOpenClawSessionHistoryFromDb(db, sessionId);
      if (history) {
        return history;
      }
    } catch {
      // Try the next agent database when this one is unavailable or unmigrated.
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close failures for read-only handles.
      }
    }
  }
  return undefined;
}

function escapeSqlLike(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}

function openClawTimestampToIso(value: unknown): string | undefined {
  const ms = asFiniteNumber(value);
  if (ms !== undefined && ms > 0) {
    return new Date(ms).toISOString();
  }
  const text = asString(value);
  if (!text) {
    return undefined;
  }
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function extractOpenClawTextContent(value: unknown): string | undefined {
  if (typeof value === 'string') {
    return value;
  }
  const blocks = asArray(value);
  if (!blocks) {
    return undefined;
  }
  const parts: string[] = [];
  for (const block of blocks) {
    const record = asObject(block);
    if (!record) {
      continue;
    }
    if (
      asString(record['type']) === 'text' &&
      typeof record['text'] === 'string'
    ) {
      parts.push(record['text']);
    }
  }
  return parts.length > 0 ? parts.join('\n') : undefined;
}

function formatOpenClawModelId(
  provider?: string,
  model?: string,
): string | undefined {
  const trimmedModel = model?.trim();
  if (!trimmedModel) {
    return undefined;
  }
  if (trimmedModel.includes('/')) {
    return trimmedModel;
  }
  const trimmedProvider = provider?.trim();
  return trimmedProvider ? `${trimmedProvider}/${trimmedModel}` : trimmedModel;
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

  override async readHistory(
    sessionId: string,
    _options?: EngineReadHistoryOptions,
    env: NodeJS.ProcessEnv = process.env,
  ): Promise<EngineSessionHistory | undefined> {
    return readOpenClawSessionHistory(sessionId, env);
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
