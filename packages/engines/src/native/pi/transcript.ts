import {
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  formatToolTitle,
} from '@morse/core';
import type {
  PromptAttachment,
} from '@morse/protocol';
import {
  asFiniteNumber as asNumber,
  asObject,
  asString,
} from '../shared/json.js';
import {
  extractBlockText,
  formatToolInput,
  summarizeToolInput,
} from '../shared/transcript.js';
import { HistorySnapshotCache } from '../shared/jsonl.js';
import { TranscriptBuilder } from '../shared/transcript-builder.js';
import { resolvePiModelLimits } from './models.js';
import { resolvePiJsonlPath } from './paths.js';

const PI_ACTIVE_TOOL_WINDOW_MS = 10 * 60_000;
const piHistoryCache = new HistorySnapshotCache<EngineSessionHistory>();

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

  return piHistoryCache.read(
    filePath,
    ({ mtimeMs }, raw) => parsePiSessionHistory(raw, mtimeMs, options?.env),
    () => true,
    (history, { mtimeMs }) =>
      history.streaming !== true ||
      Date.now() - mtimeMs <= PI_ACTIVE_TOOL_WINDOW_MS,
  );
}

function parsePiSessionHistory(
  raw: string,
  mtimeMs: number,
  env: NodeJS.ProcessEnv | undefined,
): EngineSessionHistory | undefined {
  const transcript = new TranscriptBuilder({
    mtimeMs,
    streamingWindowMs: PI_ACTIVE_TOOL_WINDOW_MS,
  });
  let lastTimelineMs: number | undefined;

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
        transcript.currentModelId = provider ? `${provider}/${modelId}` : modelId;
      }
      continue;
    }
    if (type === 'thinking_level_change') {
      const level = asString(entry['thinkingLevel']);
      if (level) {
        transcript.currentThinkingLevel = level;
      }
      continue;
    }
    if (type === 'compaction') {
      transcript.pushCompaction({
        id:
          asString(entry['id']) ??
          `pi-compact-${transcript.messages.length}`,
        text: asString(entry['summary']) ?? '',
        tokensBefore: asNumber(entry['tokensBefore']),
        createdAt: asString(entry['timestamp']) ?? new Date().toISOString(),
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
    const id = asString(entry['id']) ?? `pi-${transcript.messages.length}`;

    if (role === 'user') {
      const userMs =
        asNumber(msg['timestamp']) ?? parseTimestampMs(entry['timestamp']);
      if (userMs !== undefined) {
        lastTimelineMs = userMs;
      }
      const text = extractBlockText(msg['content']);
      const attachments = extractImageAttachments(msg['content']);
      if (text || attachments.length > 0) {
        transcript.pushUser({
          id,
          text,
          createdAt,
          ...(attachments.length > 0 ? { attachments } : {}),
        });
      }
      continue;
    }

    if (role === 'assistant') {
      const msgUsage = asObject(msg['usage']);
      if (msgUsage) {
        transcript.addUsage({
          inputTokens: asNumber(msgUsage['input']),
          outputTokens: asNumber(msgUsage['output']),
          cacheReadTokens: asNumber(msgUsage['cacheRead']),
          cacheWriteTokens: asNumber(msgUsage['cacheWrite']),
          cost: asNumber(asObject(msgUsage['cost'])?.['total']),
        });
        const total = asNumber(msgUsage['totalTokens']);
        const contextTokens =
          total ??
          (asNumber(msgUsage['input']) ?? 0) +
            (asNumber(msgUsage['cacheRead']) ?? 0) +
            (asNumber(msgUsage['cacheWrite']) ?? 0);
        if (contextTokens > 0) {
          transcript.setContext({ tokens: contextTokens });
        }
      }

      const msgProvider = asString(msg['provider']);
      const msgModel = asString(msg['model']);
      const resolvedModel = msgModel
        ? msgProvider
          ? `${msgProvider}/${msgModel}`
          : msgModel
        : transcript.currentModelId;
      const assistant = transcript.ensureAssistant({
        id,
        createdAt,
        model: resolvedModel,
        thinkingLevel: transcript.currentThinkingLevel,
      });
      if (resolvedModel && !assistant.model) {
        assistant.model = resolvedModel;
      }

      const assistantMs =
        asNumber(msg['timestamp']) ?? parseTimestampMs(entry['timestamp']);
      const content = msg['content'];
      if (typeof content === 'string') {
        transcript.appendAssistantText(content, { separateParagraphs: true });
      } else if (Array.isArray(content)) {
        for (const block of content) {
          const b = asObject(block);
          if (!b) continue;
          if (b['type'] === 'text' && typeof b['text'] === 'string') {
            transcript.appendAssistantText(b['text'], {
              separateParagraphs: true,
            });
          } else if (
            b['type'] === 'thinking' &&
            typeof b['thinking'] === 'string' &&
            b['thinking'].trim()
          ) {
            const thought = b['thinking'];
            transcript.appendAssistantThought(thought, {
              id: `${id}-thought-${assistant.steps?.length ?? 0}`,
              joinWith: '\n',
              ...(lastTimelineMs !== undefined
                ? { startedAt: lastTimelineMs }
                : {}),
              ...(lastTimelineMs !== undefined &&
              assistantMs !== undefined &&
              assistantMs >= lastTimelineMs
                ? { durationMs: assistantMs - lastTimelineMs }
                : {}),
            });
          } else if (b['type'] === 'toolCall') {
            const toolId =
              asString(b['id']) ??
              `${id}-tool-${assistant.steps?.length ?? 0}`;
            const preview = summarizeToolInput(b['arguments']);
            const input = formatToolInput(b['arguments']);
            transcript.addToolStep(toolId, {
              id: toolId,
              kind: 'tool',
              title: formatToolTitle(asString(b['name']) ?? 'Tool'),
              ...(preview ? { preview } : {}),
              ...(input ? { input } : {}),
              ...(assistantMs !== undefined ? { startedAt: assistantMs } : {}),
              status: 'running',
            });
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
      const step = toolId ? transcript.resolveToolStep(toolId) : undefined;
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

  const limits = resolvePiModelLimits(transcript.currentModelId, env);
  if (limits) {
    transcript.setContext({
      window: limits.contextWindow,
      outputLimit: limits.outputLimit,
    });
  }
  return transcript.build();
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
