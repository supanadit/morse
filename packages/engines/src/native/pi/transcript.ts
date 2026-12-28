import { readFileSync, statSync } from 'node:fs';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionMessage,
  SessionTraceStep,
} from '@morse/protocol';
import {
  asFiniteNumber as asNumber,
  asObject,
  asString,
} from '../shared/json.js';
import {
  extractBlockText,
  formatToolInput,
  formatToolTitle,
  summarizeText,
  summarizeToolInput,
} from '../shared/transcript.js';
import { resolvePiModelLimits } from './models.js';
import { resolvePiJsonlPath } from './paths.js';

const PI_ACTIVE_TOOL_WINDOW_MS = 10 * 60_000;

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

  let raw: string;
  let mtimeMs = 0;
  try {
    raw = readFileSync(filePath, 'utf8');
    mtimeMs = statSync(filePath).mtimeMs;
  } catch {
    return undefined;
  }
  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let lastTimelineMs: number | undefined;
  let currentModelId: string | undefined;
  let currentThinkingLevel: string | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  const unmatchedToolIds = new Set<string>();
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

    const msg = asObject(entry['message']);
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
      const text = extractBlockText(msg['content']);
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
      const msgUsage = asObject(msg['usage']);
      if (msgUsage) {
        const inp = asNumber(msgUsage['input']);
        const out = asNumber(msgUsage['output']);
        const cr = asNumber(msgUsage['cacheRead']);
        const cw = asNumber(msgUsage['cacheWrite']);
        const tot = asNumber(msgUsage['totalTokens']);
        const costObj = asObject(msgUsage['cost']);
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
          const b = asObject(block);
          if (!b) continue;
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
              preview: summarizeText(thought),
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
            const preview = summarizeToolInput(b['arguments']);
            const input = formatToolInput(b['arguments']);
            const startedAt = assistantMs;
            const step: SessionTraceStep = {
              id: toolId,
              kind: 'tool',
              title: formatToolTitle(toolName),
              ...(preview ? { preview } : {}),
              ...(input ? { input } : {}),
              ...(startedAt !== undefined ? { startedAt } : {}),
              status: 'running',
            };
            appendAssistantStepSegment(currentAssistant, step);
            toolStepById.set(toolId, step);
            unmatchedToolIds.add(toolId);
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
      if (toolId) {
        unmatchedToolIds.delete(toolId);
      }
      const step = toolId ? toolStepById.get(toolId) : undefined;
      if (step) {
        step.status = msg['isError'] === true ? 'failed' : 'completed';
        const out = extractBlockText(msg['content']);
        const details = asObject(msg['details']);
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

  const streaming =
    unmatchedToolIds.size > 0 &&
    mtimeMs > 0 &&
    Date.now() - mtimeMs <= PI_ACTIVE_TOOL_WINDOW_MS;

  if (!streaming) {
    for (const toolId of unmatchedToolIds) {
      const step = toolStepById.get(toolId);
      if (step && step.status === 'running') {
        step.status = 'completed';
      }
    }
  }

  const limits = resolvePiModelLimits(currentModelId, options?.env);

  return {
    messages,
    currentModelId,
    currentThinkingLevel,
    ...(streaming ? { streaming: true } : {}),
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

function extractImageAttachments(content: unknown): PromptAttachment[] {
  if (!Array.isArray(content)) return [];
  const attachments: PromptAttachment[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const obj = asObject(content[i]);
    if (!obj || obj['type'] !== 'image') continue;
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

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw !== 'string' || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : undefined;
}
