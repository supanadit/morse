import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineModelOption,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionMessage,
  SessionTraceStep,
} from '@morse/protocol';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir, type EngineModelMetadata } from '../adapter.js';
import {
  JsonlSummaryCache,
  readJsonlHead,
  readJsonlTail,
} from '../jsonl-head.js';

const piSummaryCache = new JsonlSummaryCache<EngineSessionSummary | undefined>();

export function readPiSessionHistory(
  sessionId: string,
  options?: EngineReadHistoryOptions & {
    sessionsRoot?: string;
    env?: NodeJS.ProcessEnv;
  },
): EngineSessionHistory | undefined {
  const filePath = resolvePiJsonlPath(
    sessionId,
    options?.file,
    options?.env,
    options?.sessionsRoot,
  );
  if (!filePath) {
    return undefined;
  }

  const raw = readFileSync(filePath, 'utf8');
  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let lastTimelineMs: number | undefined;
  let currentModelId: string | undefined;
  let currentThinkingLevel: string | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  let lastContextTokens: number | undefined;
  let hasUsage = false;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const type = entry['type'];
    if (type === 'model_change') {
      const provider = asString(entry['provider']);
      const modelId = asString(entry['modelId']);
      if (modelId) {
        currentModelId = provider ? `${provider}/${modelId}` : modelId;
      }
      continue;
    }
    if (type === 'thinking_level_change') {
      const level = asString(entry['thinkingLevel']);
      if (level) {
        currentThinkingLevel = level;
      }
      continue;
    }
    if (type === 'compaction') {
      const summary = asString(entry['summary']) ?? '';
      const tokensBefore = asNumber(entry['tokensBefore']);
      const createdAt = asString(entry['timestamp']) ?? new Date().toISOString();
      const id = asString(entry['id']) ?? `pi-compact-${messages.length}`;
      currentAssistant = undefined;
      messages.push({
        id,
        role: 'compaction',
        text: summary,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        createdAt,
      });
      continue;
    }
    if (type !== 'message') {
      continue;
    }

    const msg = entry['message'] as Record<string, unknown> | undefined;
    if (!msg) continue;
    const role = msg['role'];
    const createdAt = asString(entry['timestamp']) ?? new Date().toISOString();
    const id = asString(entry['id']) ?? `pi-${messages.length}`;

    if (role === 'user') {
      const userMs =
        asNumber(msg['timestamp']) ?? parseTimestampMs(entry['timestamp']);
      if (userMs !== undefined) {
        lastTimelineMs = userMs;
      }
      const text = extractText(msg['content']);
      const attachments = extractImageAttachments(msg['content']);
      if (text || attachments.length > 0) {
        currentAssistant = undefined;
        messages.push({
          id,
          role: 'user',
          text,
          ...(attachments.length > 0 ? { attachments } : {}),
          createdAt,
        });
      }
      continue;
    }

    if (role === 'assistant') {
      const msgUsage = msg['usage'] as Record<string, unknown> | undefined;
      if (msgUsage && typeof msgUsage === 'object') {
        const inp = asNumber(msgUsage['input']);
        const out = asNumber(msgUsage['output']);
        const cr = asNumber(msgUsage['cacheRead']);
        const cw = asNumber(msgUsage['cacheWrite']);
        const tot = asNumber(msgUsage['totalTokens']);
        const costObj = msgUsage['cost'] as Record<string, unknown> | undefined;
        const cost = asNumber(costObj?.['total']);
        if (inp !== undefined) {
          totalInput += inp;
          hasUsage = true;
        }
        if (out !== undefined) {
          totalOutput += out;
          hasUsage = true;
        }
        if (cr !== undefined) {
          totalCacheRead += cr;
          hasUsage = true;
        }
        if (cw !== undefined) {
          totalCacheWrite += cw;
          hasUsage = true;
        }
        if (cost !== undefined) {
          totalCost += cost;
          hasUsage = true;
        }
        const ctx = tot ?? (inp ?? 0) + (cr ?? 0) + (cw ?? 0);
        if (ctx > 0) {
          lastContextTokens = ctx;
          hasUsage = true;
        }
      }

      const msgProvider = asString(msg['provider']);
      const msgModel = asString(msg['model']);
      const resolvedModel = msgModel
        ? msgProvider
          ? `${msgProvider}/${msgModel}`
          : msgModel
        : currentModelId;

      if (!currentAssistant) {
        currentAssistant = {
          id,
          role: 'assistant',
          text: '',
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(currentThinkingLevel
            ? { thinkingLevel: currentThinkingLevel }
            : {}),
          createdAt,
        };
        messages.push(currentAssistant);
      } else if (resolvedModel && !currentAssistant.model) {
        currentAssistant.model = resolvedModel;
      }

      const assistantMs =
        asNumber(msg['timestamp']) ?? parseTimestampMs(entry['timestamp']);
      const content = msg['content'];
      if (typeof content === 'string') {
        appendAssistantTextSegment(currentAssistant, content, {
          separateParagraphs: true,
        });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b['type'] === 'text' && typeof b['text'] === 'string') {
            appendAssistantTextSegment(currentAssistant, b['text'], {
              separateParagraphs: true,
            });
          } else if (
            b['type'] === 'thinking' &&
            typeof b['thinking'] === 'string' &&
            b['thinking'].trim()
          ) {
            const thought = b['thinking'];
            const thoughtDurationMs =
              lastTimelineMs !== undefined &&
              assistantMs !== undefined &&
              assistantMs >= lastTimelineMs
                ? assistantMs - lastTimelineMs
                : undefined;
            currentAssistant.thinking =
              (currentAssistant.thinking ? `${currentAssistant.thinking}\n` : '') +
              thought;
            appendAssistantStepSegment(currentAssistant, {
              id: `${id}-thought-${currentAssistant.steps?.length ?? 0}`,
              kind: 'thought',
              title: 'Thinking',
              preview: summarize(thought),
              content: thought,
              ...(lastTimelineMs !== undefined
                ? { startedAt: lastTimelineMs }
                : {}),
              ...(thoughtDurationMs !== undefined
                ? { durationMs: thoughtDurationMs }
                : {}),
              status: 'completed',
            });
          } else if (b['type'] === 'toolCall') {
            const toolId =
              asString(b['id']) ??
              `${id}-tool-${currentAssistant.steps?.length ?? 0}`;
            const toolName = asString(b['name']) ?? 'Tool';
            const preview = summarizeInput(b['arguments']);
            const input = formatToolInput(b['arguments']);
            const startedAt = assistantMs;
            const step: SessionTraceStep = {
              id: toolId,
              kind: 'tool',
              title: formatToolTitle(toolName),
              ...(preview ? { preview } : {}),
              ...(input ? { input } : {}),
              ...(startedAt !== undefined ? { startedAt } : {}),
              status: 'completed',
            };
            appendAssistantStepSegment(currentAssistant, step);
            toolStepById.set(toolId, step);
          }
        }
      }
      if (assistantMs !== undefined) {
        lastTimelineMs = assistantMs;
      }
      continue;
    }

    if (role === 'toolResult') {
      const toolId = asString(msg['toolCallId']);
      const step = toolId ? toolStepById.get(toolId) : undefined;
      if (step) {
        if (msg['isError'] === true) {
          step.status = 'failed';
        }
        const out = extractText(msg['content']);
        const details = msg['details'] as Record<string, unknown> | undefined;
        const diff = details ? asString(details['diff']) : undefined;
        if (out) {
          step.output = out;
        } else if (diff) {
          step.output = diff;
        }
        const endedAt =
          asNumber(msg['timestamp']) ?? parseTimestampMs(entry['timestamp']);
        if (endedAt !== undefined) {
          lastTimelineMs = endedAt;
        }
        if (
          step.startedAt !== undefined &&
          endedAt !== undefined &&
          endedAt >= step.startedAt
        ) {
          step.durationMs = endedAt - step.startedAt;
        }
      }
    }
  }

  const limits = resolvePiModelLimits(currentModelId);

  return {
    messages,
    currentModelId,
    currentThinkingLevel,
    ...(hasUsage || limits
      ? {
          usage: {
            contextTokens: lastContextTokens,
            contextWindow: limits?.contextWindow,
            outputLimit: limits?.outputLimit,
            inputTokens: totalInput || undefined,
            outputTokens: totalOutput || undefined,
            cacheReadTokens: totalCacheRead || undefined,
            cacheWriteTokens: totalCacheWrite || undefined,
            cost: totalCost || undefined,
          },
        }
      : {}),
  };
}

export type PiModelLimitInfo = EngineModelMetadata;

let cachedPiModelsPath = '';
let cachedPiModelsMtime = -1;
let cachedPiLimits = new Map<string, PiModelLimitInfo>();

function resolvePiAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env['PI_CODING_AGENT_DIR']?.trim();
  return custom || join(resolveHomeDir(env), '.pi', 'agent');
}

function resolvePiSessionsRoot(env: NodeJS.ProcessEnv = process.env): string {
  const custom = env['PI_CODING_AGENT_SESSION_DIR']?.trim();
  return custom || join(resolvePiAgentDir(env), 'sessions');
}

export function resolvePiModelLimits(
  modelId: string | undefined,
  env?: NodeJS.ProcessEnv,
): PiModelLimitInfo | undefined {
  if (!modelId) return undefined;
  const map = loadPiModelLimitsMap(env);
  const direct = map.get(modelId);
  if (direct) return direct;
  const slash = modelId.indexOf('/');
  if (slash !== -1) {
    return map.get(modelId.slice(slash + 1));
  }
  return undefined;
}

export function listPiConfigModels(
  env?: NodeJS.ProcessEnv,
): EngineModelOption[] {
  const map = loadPiModelLimitsMap(env);
  const seen = new Set<string>();
  const models: EngineModelOption[] = [];
  for (const [key, info] of map.entries()) {
    if (!key.includes('/') || seen.has(key)) continue;
    seen.add(key);
    models.push({
      id: key,
      name: info.name ?? key,
      ...(info.provider ? { provider: info.provider } : {}),
      ...(info.contextWindow ? { contextWindow: info.contextWindow } : {}),
      ...(info.outputLimit ? { outputLimit: info.outputLimit } : {}),
      ...(info.capabilities?.length ? { capabilities: info.capabilities } : {}),
    });
  }
  return models;
}

function loadPiModelLimitsMap(
  env: NodeJS.ProcessEnv = process.env,
): Map<string, PiModelLimitInfo> {
  const modelsPath = join(resolvePiAgentDir(env), 'models.json');
  if (modelsPath !== cachedPiModelsPath) {
    cachedPiModelsPath = modelsPath;
    cachedPiModelsMtime = -1;
    cachedPiLimits = new Map();
  }
  if (!existsSync(modelsPath)) {
    return cachedPiLimits;
  }
  try {
    const mtime = statSync(modelsPath).mtimeMs;
    if (mtime === cachedPiModelsMtime) {
      return cachedPiLimits;
    }
    const raw = JSON.parse(readFileSync(modelsPath, 'utf8')) as Record<
      string,
      unknown
    >;
    const next = new Map<string, PiModelLimitInfo>();
    const providers = raw['providers'];
    if (providers && typeof providers === 'object') {
      for (const [providerId, cfg] of Object.entries(
        providers as Record<string, unknown>,
      )) {
        if (!cfg || typeof cfg !== 'object') continue;
        const models = (cfg as Record<string, unknown>)['models'];
        if (!Array.isArray(models)) continue;
        for (const item of models) {
          if (!item || typeof item !== 'object') continue;
          const m = item as Record<string, unknown>;
          const id = asString(m['id']);
          const name = asString(m['name']);
          const contextWindow = asNumber(m['contextWindow']);
          const outputLimit = asNumber(m['maxTokens']);
          const rawInput = m['input'];
          const capabilities = Array.isArray(rawInput)
            ? rawInput.filter((x): x is string => typeof x === 'string')
            : undefined;
          if (id && (contextWindow || outputLimit || capabilities?.length || name)) {
            const info: PiModelLimitInfo = {
              provider: providerId,
              name,
              contextWindow,
              outputLimit,
              capabilities,
            };
            next.set(`${providerId}/${id}`, info);
            if (!next.has(id)) next.set(id, info);
          }
        }
      }
    }
    cachedPiModelsMtime = mtime;
    cachedPiLimits = next;
    return next;
  } catch {
    return cachedPiLimits;
  }
}

export function resolvePiJsonlPath(
  sessionId: string,
  file?: string,
  env?: NodeJS.ProcessEnv,
  sessionsRootOverride?: string,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const sessionsRoot = sessionsRootOverride ?? resolvePiSessionsRoot(env);
  if (!existsSync(sessionsRoot)) {
    return undefined;
  }

  const needle = `_${sessionId}.jsonl`;
  for (const dir of readdirSync(sessionsRoot)) {
    const folder = join(sessionsRoot, dir);
    let files: string[];
    try {
      files = readdirSync(folder);
    } catch {
      continue;
    }
    const hit = files.find((f) => f.endsWith(needle));
    if (hit) {
      return join(folder, hit);
    }
  }
  return undefined;
}

/**
 * Lists Pi-family sessions persisted as JSONL files under a sessions root.
 */
export function listPiSessions(
  options?: EngineSessionListOptions,
  env?: NodeJS.ProcessEnv,
  sessionsRootOverride?: string,
): EngineSessionSummary[] {
  const sessionsRoot = sessionsRootOverride ?? resolvePiSessionsRoot(env);
  if (!existsSync(sessionsRoot)) {
    return [];
  }

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const entry of readdirSync(sessionsRoot)) {
    const folder = join(sessionsRoot, entry);
    let files: string[];
    try {
      files = readdirSync(folder);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const fullPath = join(folder, file);
      const summary = readPiSessionSummary(fullPath, file);
      if (!summary) continue;
      if (filterCwd && summary.cwd !== filterCwd) continue;
      summaries.push(summary);
    }
  }

  summaries.sort((a, b) =>
    (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''),
  );
  return summaries;
}

function readPiSessionSummary(
  filePath: string,
  fileName: string,
): EngineSessionSummary | undefined {
  const cached = piSummaryCache.get(filePath);
  if (cached.hit) {
    return cached.value;
  }

  const head = readJsonlHead(filePath);
  if (!head) {
    return undefined;
  }

  let sessionId: string | undefined;
  let cwd = '';
  let title: string | undefined;
  let parentSessionId: string | undefined;
  let updatedAt: string | undefined;

  const inspectLines = (lines: readonly string[], allowFirstUserTitle: boolean) => {
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const ts = asString(record['timestamp']);
      if (ts) updatedAt = ts;

      const type = record['type'];
      if (type === 'session') {
        sessionId = asString(record['id']) ?? sessionId;
        cwd = asString(record['cwd']) ?? cwd;
        const parent = asString(record['parentSession']);
        if (parent) parentSessionId = parent;
        continue;
      }
      if (type === 'session_info') {
        const name = asString(record['name']);
        if (name) title = name;
        continue;
      }
      if (allowFirstUserTitle && !title && type === 'message') {
        const msg = record['message'] as Record<string, unknown> | undefined;
        if (msg?.['role'] === 'user') {
          const text = extractText(msg['content']);
          if (text) title = summarize(text);
        }
      }
    }
  };

  inspectLines(head.lines, true);
  if (head.truncated) {
    // Check only the bounded tail for any late `session_info` rename or final timestamp.
    inspectLines(readJsonlTail(filePath, head.size), false);
  }

  if (!sessionId) {
    const underscore = fileName.lastIndexOf('_');
    const stem = fileName.slice(0, -'.jsonl'.length);
    sessionId = underscore !== -1 ? stem.slice(underscore + 1) : stem;
  }
  if (!updatedAt) {
    updatedAt = new Date(head.mtimeMs).toISOString();
  }

  const summary: EngineSessionSummary = {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(parentSessionId ? { parentSessionId, origin: 'fork' as const } : {}),
  };
  piSummaryCache.set(filePath, head.mtimeMs, head.size, summary);
  return summary;
}

function extractImageAttachments(content: unknown): PromptAttachment[] {
  if (!Array.isArray(content)) return [];
  const attachments: PromptAttachment[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const item = content[i];
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    if (obj['type'] !== 'image') continue;
    const data = asString(obj['data']);
    const mimeType = asString(obj['mimeType']) ?? 'image/png';
    if (!data) continue;
    const ext = mimeType.split('/')[1]?.split('+')[0] || 'png';
    attachments.push({
      id: `hist-img-${i}`,
      name: `image.${ext}`,
      mimeType,
      size: Math.floor((data.length * 3) / 4),
      dataUrl: `data:${mimeType};base64,${data}`,
    });
  }
  return attachments;
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (
      item &&
      typeof item === 'object' &&
      (item as Record<string, unknown>)['type'] === 'text' &&
      typeof (item as Record<string, unknown>)['text'] === 'string'
    ) {
      parts.push((item as Record<string, unknown>)['text'] as string);
    }
  }
  return parts.join('\n').trim();
}

function formatToolInput(input: unknown): string | undefined {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!input || typeof input !== 'object') {
    return undefined;
  }
  try {
    const json = JSON.stringify(input, null, 2);
    return json && json !== '{}' ? json : undefined;
  } catch {
    return undefined;
  }
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}

function summarizeInput(input: unknown): string | undefined {
  if (typeof input === 'string' && input.trim()) return summarize(input);
  if (!input || typeof input !== 'object') return undefined;
  const obj = input as Record<string, unknown>;
  const preferred =
    asString(obj['command']) ??
    asString(obj['CommandLine']) ??
    asString(obj['path']) ??
    asString(obj['file_path']) ??
    asString(obj['filePath']) ??
    asString(obj['query']) ??
    asString(obj['pattern']) ??
    asString(obj['url']);
  if (preferred) return summarize(preferred);
  try {
    const json = JSON.stringify(obj);
    return json && json !== '{}' ? summarize(json) : undefined;
  } catch {
    return undefined;
  }
}

function formatToolTitle(name: string): string {
  const map: Record<string, string> = {
    bash: 'Run',
    execute: 'Run',
    shell: 'Run',
    run_command: 'Run',
    read: 'Read',
    edit: 'Edit',
    write: 'Write',
    grep: 'Search',
    glob: 'Find',
  };
  return map[name.toLowerCase()] ?? name.charAt(0).toUpperCase() + name.slice(1);
}

function summarize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
