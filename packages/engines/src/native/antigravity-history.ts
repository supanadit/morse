import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  deriveSessionId,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
  TraceStepStatus,
} from '@morse/protocol';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveHomeDir } from './adapter.js';
import { HistorySnapshotCache } from './shared/jsonl.js';
import { asFiniteNumber as asNumber } from './shared/json.js';

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOOL_OUTPUT_CHARS = 16_000;
/**
 * Crash-safety staleness ceiling for `RUNNING` entries or pending tool calls.
 * Must be generous enough that long thinking, tools, or subagent waits do not
 * prematurely flip `streaming` to false and drain queued prompts mid-turn.
 */
const EXTERNAL_STREAMING_WINDOW_MS = 10 * 60_000;
const THINKING_SUFFIX_RE = /-(low|medium|high|xhigh)$/i;
const antigravityHistoryCache = new HistorySnapshotCache<EngineSessionHistory>();

interface RawTranscriptEntry {
  step_index?: unknown;
  source?: unknown;
  type?: unknown;
  status?: unknown;
  created_at?: unknown;
  model?: unknown;
  input_tokens?: unknown;
  cache_read_tokens?: unknown;
  output_tokens?: unknown;
  thinking?: unknown;
  content?: unknown;
  error?: unknown;
  tool_calls?: unknown;
  media?: unknown;
}

export function resolveAntigravityConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveHomeDir(env), '.gemini', 'antigravity-cli');
}

export function resolveAntigravityTranscriptPath(
  sessionId: string,
  file?: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const logsDir = join(
    resolveAntigravityConfigDir(env),
    'brain',
    sessionId,
    '.system_generated',
    'logs',
  );
  const fullPath = join(logsDir, 'transcript_full.jsonl');
  if (existsSync(fullPath)) {
    return fullPath;
  }
  const compactPath = join(logsDir, 'transcript.jsonl');
  if (existsSync(compactPath)) {
    return compactPath;
  }
  return undefined;
}

/**
 * Reads an Antigravity CLI local JSONL transcript from
 * `~/.gemini/antigravity-cli/brain/<sessionId>/.system_generated/logs/transcript[_full].jsonl`
 * into a normalized {@link EngineSessionHistory}, preserving `CHECKPOINT`
 * entries as `compaction` messages so compaction separators survive reloads.
 */
export function readAntigravitySessionHistory(
  sessionId: string,
  options?: EngineReadHistoryOptions & { env?: NodeJS.ProcessEnv },
): EngineSessionHistory | undefined {
  const filePath = resolveAntigravityTranscriptPath(
    sessionId,
    options?.file,
    options?.env,
  );
  if (!filePath) {
    return undefined;
  }

  return antigravityHistoryCache.read(
    filePath,
    ({ mtimeMs }, raw) => parseAntigravitySessionHistory(raw, mtimeMs),
    (history) => history.streaming !== true,
  );
}

function parseAntigravitySessionHistory(
  raw: string,
  mtimeMs: number,
): EngineSessionHistory | undefined {
  const entries: RawTranscriptEntry[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        entries.push(parsed as RawTranscriptEntry);
      }
    } catch {
      // Skip malformed or partially flushed lines.
    }
  }

  if (entries.length === 0) {
    return undefined;
  }

  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let pendingTools: Array<{
    step: SessionTraceStep;
    name: string;
    args: unknown;
    createdAt: string;
  }> = [];
  const bgTasksById = new Map<string, SessionBackgroundTask>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let latestContextTokens: number | undefined;
  let hasUsage = false;

  const finalizePendingTools = () => {
    for (const item of pendingTools) {
      if (item.step.status === 'running') {
        item.step.status = 'completed';
      }
    }
    pendingTools = [];
  };

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    const type = asString(entry.type);
    const source = asString(entry.source);
    const status = asString(entry.status);
    const stepIndex = asNumber(entry.step_index) ?? i;
    const createdAt = asString(entry.created_at) ?? new Date().toISOString();

    if (type === 'SYSTEM_MESSAGE') {
      continue;
    }

    if (type === 'CHECKPOINT') {
      finalizePendingTools();
      currentAssistant = undefined;

      const inp = asNumber(entry.input_tokens) ?? 0;
      const cacheRead = asNumber(entry.cache_read_tokens) ?? 0;
      const tokensBefore = inp + cacheRead;
      const text = (asString(entry.content) ?? '').trim();

      messages.push({
        id: `agy-step-${stepIndex}`,
        role: 'compaction',
        text,
        ...(tokensBefore > 0 ? { tokensBefore } : {}),
        createdAt,
      });
      latestContextTokens = undefined;
      continue;
    }

    if (type === 'USER_INPUT' || source === 'USER_EXPLICIT') {
      finalizePendingTools();
      currentAssistant = undefined;

      const rawContent = asString(entry.content) ?? '';
      const text = extractUserRequestText(rawContent);
      const attachments = extractMediaAttachments(entry.media, stepIndex);

      // Hide raw `/compact` user prompts immediately followed by a CHECKPOINT
      // so the transcript shows the clean compaction separator instead.
      if (
        attachments.length === 0 &&
        isCompactSlashCommand(text) &&
        isNextMeaningfulEntryCheckpoint(entries, i)
      ) {
        continue;
      }

      if (!text && attachments.length === 0) {
        continue;
      }

      const isReactiveWake =
        source !== 'USER_EXPLICIT' &&
        !rawContent.includes('<USER_REQUEST>') &&
        attachments.length === 0;
      if (isReactiveWake) {
        reconcileAgyBgTaskCompletion(bgTasksById, rawContent, createdAt);
        messages.push({
          id: `agy-step-${stepIndex}`,
          role: 'system',
          systemKind: 'wake',
          text: summarize(text) || text,
          createdAt,
        });
        continue;
      }

      messages.push({
        id: `agy-step-${stepIndex}`,
        role: 'user',
        text,
        ...(attachments.length > 0 ? { attachments } : {}),
        createdAt,
      });
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      finalizePendingTools();

      const inp = asNumber(entry.input_tokens);
      const cacheRead = asNumber(entry.cache_read_tokens);
      const out = asNumber(entry.output_tokens);
      if (inp !== undefined || out !== undefined || cacheRead !== undefined) {
        hasUsage = true;
        if (inp !== undefined) totalInput += inp;
        if (cacheRead !== undefined) totalCacheRead += cacheRead;
        if (out !== undefined) totalOutput += out;
        const turnContext = (inp ?? 0) + (cacheRead ?? 0);
        if (turnContext > 0) {
          latestContextTokens = turnContext;
        }
      }

      const rawModel = asString(entry.model);
      const { model, thinkingLevel } = parseAntigravityModelTag(rawModel);
      const thinking = asString(entry.thinking);
      const content = asString(entry.content);
      const toolCalls = Array.isArray(entry.tool_calls) ? entry.tool_calls : [];
      // A CANCELED/ERROR planner response will never receive trailing GENERIC
      // results for its tool calls, so those steps must not stay marked as
      // running (which would keep the session "streaming" after an abort).
      const terminalPlannerStatus =
        status === 'CANCELED' ||
        status === 'CANCELLED' ||
        status === 'ABORTED' ||
        status === 'ERROR';
      const terminalStepStatus: TraceStepStatus = terminalPlannerStatus
        ? 'failed'
        : 'running';

      if (!thinking && !content && toolCalls.length === 0) {
        continue;
      }

      if (!currentAssistant) {
        currentAssistant = {
          id: `agy-step-${stepIndex}`,
          role: 'assistant',
          text: '',
          ...(model ? { model } : {}),
          ...(thinkingLevel ? { thinkingLevel } : {}),
          createdAt,
        };
        messages.push(currentAssistant);
      } else {
        if (model && !currentAssistant.model) {
          currentAssistant.model = model;
        }
        if (thinkingLevel && !currentAssistant.thinkingLevel) {
          currentAssistant.thinkingLevel = thinkingLevel;
        }
      }

      if (thinking && thinking.trim()) {
        currentAssistant.thinking = currentAssistant.thinking
          ? `${currentAssistant.thinking}\n\n${thinking}`
          : thinking;
        appendAssistantStepSegment(currentAssistant, {
          id: `agy-thought-${stepIndex}`,
          kind: 'thought',
          title: 'Thinking',
          content: thinking,
          preview: summarize(thinking),
          status: status === 'RUNNING' ? 'running' : 'completed',
        });
      }

      for (let t = 0; t < toolCalls.length; t += 1) {
        const call = toolCalls[t];
        if (!call || typeof call !== 'object') continue;
        const rec = call as Record<string, unknown>;
        const name = asString(rec['name']) ?? 'Tool';
        const parsedArgs = parseToolArgs(rec['args']);
        const inputText = formatToolInput(parsedArgs);
        const preview = summarizeToolArgs(parsedArgs);
        const step: SessionTraceStep = {
          id: `agy-tool-${stepIndex}-${t}`,
          kind: 'tool',
          title: name,
          ...(preview ? { preview } : {}),
          ...(inputText ? { input: inputText } : {}),
          status: terminalStepStatus,
        };
        if (!terminalPlannerStatus) {
          pendingTools.push({ step, name, args: parsedArgs, createdAt });
        }
        appendAssistantStepSegment(currentAssistant, step);
      }

      if (content && content.trim()) {
        appendAssistantTextSegment(currentAssistant, content);
      }
      continue;
    }

    if (type === 'GENERIC') {
      const pending = pendingTools.shift();
      if (!pending) {
        continue;
      }
      const step = pending.step;
      if (status === 'ERROR') {
        step.status = 'failed';
      } else if (status === 'RUNNING') {
        step.status = 'running';
      } else {
        step.status = 'completed';
      }
      const errText = asString(entry.error);
      const rawOut = errText ?? stripGenericMetadata(asString(entry.content) ?? '');
      if (rawOut) {
        step.output =
          rawOut.length > MAX_TOOL_OUTPUT_CHARS
            ? `${rawOut.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n…`
            : rawOut;
      }
      if (status !== 'ERROR' && status !== 'RUNNING') {
        recordAgyBackgroundTask(
          bgTasksById,
          pending.name,
          pending.args,
          rawOut,
          pending.createdAt,
          createdAt,
        );
      }
    }
  }

  const lastEntry = entries[entries.length - 1];
  const lastStatus = asString(lastEntry?.status);
  const hasPendingRunningTools = pendingTools.some(
    (item) => item.step.status === 'running',
  );
  const activelyStreaming =
    (lastStatus === 'RUNNING' || hasPendingRunningTools) &&
    mtimeMs > 0 &&
    Date.now() - mtimeMs <= EXTERNAL_STREAMING_WINDOW_MS;

  if (!activelyStreaming) {
    finalizePendingTools();
    for (const msg of messages) {
      if (msg.steps) {
        for (const step of msg.steps) {
          if (step.status === 'running') {
            step.status = 'completed';
          }
        }
      }
    }
  }

  if (messages.length === 0) {
    return undefined;
  }

  const backgroundTasks = [...bgTasksById.values()];
  const runningBgCount = backgroundTasks.filter(
    (t) => t.status === 'running',
  ).length;

  return {
    messages,
    ...(activelyStreaming ? { streaming: true } : {}),
    ...(runningBgCount > 0
      ? { backgroundActive: true, activeSubagents: runningBgCount }
      : {}),
    ...(backgroundTasks.length > 0 ? { backgroundTasks } : {}),
    ...(hasUsage
      ? {
          usage: {
            ...(latestContextTokens !== undefined
              ? { contextTokens: latestContextTokens }
              : {}),
            ...(totalInput > 0 ? { inputTokens: totalInput } : {}),
            ...(totalOutput > 0 ? { outputTokens: totalOutput } : {}),
            ...(totalCacheRead > 0 ? { cacheReadTokens: totalCacheRead } : {}),
          },
        }
      : {}),
  };
}

function extractUserRequestText(raw: string): string {
  if (!raw) return '';
  const matches = [...raw.matchAll(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/g)];
  const lastMatch = matches[matches.length - 1];
  if (lastMatch && lastMatch[1] !== undefined) {
    return lastMatch[1].trim();
  }
  return raw
    .replace(/<CONTEXT_SUMMARY>[\s\S]*?<\/CONTEXT_SUMMARY>/g, '')
    .replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '')
    .trim();
}

function isCompactSlashCommand(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === '/compact' || /^\/compact\s+/i.test(trimmed);
}

function isNextMeaningfulEntryCheckpoint(
  entries: readonly RawTranscriptEntry[],
  fromIndex: number,
): boolean {
  for (let j = fromIndex + 1; j < entries.length; j += 1) {
    const nextType = asString(entries[j]?.type);
    if (nextType === 'SYSTEM_MESSAGE') {
      continue;
    }
    return nextType === 'CHECKPOINT';
  }
  return false;
}

function extractMediaAttachments(
  rawMedia: unknown,
  stepIndex: number,
): PromptAttachment[] {
  if (!Array.isArray(rawMedia)) return [];
  const attachments: PromptAttachment[] = [];
  for (let idx = 0; idx < rawMedia.length; idx += 1) {
    const item = rawMedia[idx];
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const mimeType = asString(rec['mime_type']) ?? 'application/octet-stream';
    const uri = asString(rec['uri']);
    if (!uri) continue;

    let size = 0;
    let dataUrl: string | undefined;
    if (existsSync(uri)) {
      try {
        const stats = statSync(uri);
        size = stats.size;
        if (mimeType.startsWith('image/') && size > 0 && size <= MAX_INLINE_IMAGE_BYTES) {
          const buf = readFileSync(uri);
          dataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
        }
      } catch {
        // Best-effort local media hydration.
      }
    }

    attachments.push({
      id: `agy-media-${stepIndex}-${idx}`,
      name: basename(uri),
      mimeType,
      size,
      ...(dataUrl ? { dataUrl } : {}),
    });
  }
  return attachments;
}

function parseAntigravityModelTag(raw: string | undefined): {
  model?: string;
  thinkingLevel?: string;
} {
  if (!raw) return {};
  const match = THINKING_SUFFIX_RE.exec(raw);
  if (!match) {
    return { model: raw };
  }
  return {
    model: raw.slice(0, match.index),
    thinkingLevel: match[1]!.toLowerCase(),
  };
}

function parseToolArgs(rawArgs: unknown): unknown {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return rawArgs;
  }
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(rawArgs as Record<string, unknown>)) {
    if (typeof val === 'string') {
      try {
        out[key] = JSON.parse(val) as unknown;
      } catch {
        out[key] = val;
      }
    } else {
      out[key] = val;
    }
  }
  return out;
}

function formatToolInput(args: unknown): string | undefined {
  if (args === undefined || args === null) return undefined;
  if (typeof args === 'string') return args;
  try {
    const text = JSON.stringify(args, null, 2);
    return text.length > 4_000 ? `${text.slice(0, 4_000)}\n…` : text;
  } catch {
    return undefined;
  }
}

function summarizeToolArgs(args: unknown): string | undefined {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined;
  const rec = args as Record<string, unknown>;
  for (const key of [
    'toolSummary',
    'Path',
    'path',
    'CommandLine',
    'command',
    'query',
    'Query',
  ]) {
    const val = rec[key];
    if (typeof val === 'string' && val.trim()) {
      return summarize(val);
    }
  }
  return undefined;
}

function stripGenericMetadata(content: string): string {
  const lines = content.split('\n');
  let start = 0;
  while (
    start < lines.length &&
    (lines[start]!.startsWith('Created At:') ||
      lines[start]!.startsWith('Completed At:'))
  ) {
    start += 1;
  }
  return lines.slice(start).join('\n').trim();
}

function summarize(text: string): string {
  const firstLine = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return '';
  return firstLine.length > 100 ? `${firstLine.slice(0, 97)}...` : firstLine;
}

function recordAgyBackgroundTask(
  tasks: Map<string, SessionBackgroundTask>,
  toolName: string,
  args: unknown,
  output: string,
  startedAt: string,
  completedAt: string,
): void {
  const argsRec =
    args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : undefined;

  if (toolName === 'run_command') {
    const taskIdMatch =
      /running as a background task with task id:\s*([^\s.,]+)/i.exec(output);
    if (!taskIdMatch?.[1]) {
      return;
    }
    const taskId = taskIdMatch[1];
    const logMatch =
      /Task logs are available at:\s*(?:file:\/\/)?([^\s\n]+)/i.exec(output);
    const command = asString(argsRec?.['CommandLine'])?.trim();
    const summary = asString(argsRec?.['toolSummary'])?.trim();
    tasks.set(taskId, {
      id: `agy-task-${taskId}`,
      kind: 'process',
      title: summary || (command ? summarize(command) : 'Background command'),
      ...(command ? { detail: command } : {}),
      status: 'running',
      startedAt,
      engineTaskId: taskId,
      ...(logMatch?.[1] ? { logPath: logMatch[1] } : {}),
      currentActivity: 'Running in background…',
    });
    return;
  }

  if (toolName === 'invoke_subagent') {
    const convMatch =
      /conversation(?:\s*id|Id)["':\s=]+([a-zA-Z0-9_-]{8,})/i.exec(output);
    const subId = convMatch?.[1] ?? `sub-${tasks.size + 1}`;
    const role = asString(argsRec?.['Role'])?.trim();
    const typeName = asString(argsRec?.['TypeName'])?.trim();
    const prompt = asString(argsRec?.['Prompt'])?.trim();
    tasks.set(subId, {
      id: `agy-sub-${subId}`,
      kind: 'subagent',
      title: role || typeName || 'Subagent',
      ...(prompt ? { detail: summarize(prompt) } : {}),
      status: 'running',
      startedAt,
      engineTaskId: subId,
      ...(convMatch?.[1]
        ? {
            childSessionId: deriveSessionId({
              engine: 'agy',
              sessionId: convMatch[1],
            }),
          }
        : {}),
      currentActivity: 'Running…',
    });
    return;
  }

  if (toolName === 'schedule') {
    const taskIdMatch = /task\s*id["':\s=]+([^\s.,"]+)/i.exec(output);
    const id = taskIdMatch?.[1] ?? `timer-${tasks.size + 1}`;
    const cron = asString(argsRec?.['CronExpression'])?.trim();
    const dur = asNumber(argsRec?.['DurationSeconds']);
    const prompt = asString(argsRec?.['Prompt'])?.trim();
    tasks.set(id, {
      id: `agy-timer-${id}`,
      kind: 'timer',
      title: cron
        ? `Cron (${cron})`
        : dur !== undefined
          ? `Timer (${dur}s)`
          : 'Scheduled task',
      ...(prompt ? { detail: summarize(prompt) } : {}),
      status: 'running',
      startedAt,
      engineTaskId: id,
    });
    return;
  }

  if (toolName === 'manage_task' && asString(argsRec?.['Action']) === 'kill') {
    const taskId = asString(argsRec?.['TaskId'])?.trim();
    if (taskId) {
      const existing = tasks.get(taskId);
      if (existing) {
        existing.status = 'killed';
        existing.completedAt = completedAt;
        existing.currentActivity = undefined;
      }
    }
  }
}

function reconcileAgyBgTaskCompletion(
  tasks: Map<string, SessionBackgroundTask>,
  rawContent: string,
  completedAt: string,
): void {
  const idMatch =
    /(?:task id|sender)[=":\s]+([^\s"\]]+)/i.exec(rawContent);
  const exitMatch = /exited with code\s+(-?\d+)/i.exec(rawContent);
  const exitCode = exitMatch ? Number(exitMatch[1]) : undefined;
  const killed = /was canceled|killed/i.test(rawContent);

  if (idMatch?.[1]) {
    const target = tasks.get(idMatch[1]);
    if (target && target.status === 'running') {
      target.status = killed
        ? 'killed'
        : exitCode !== undefined && exitCode !== 0
          ? 'failed'
          : 'completed';
      target.completedAt = completedAt;
      if (exitCode !== undefined) target.exitCode = exitCode;
      target.currentActivity = undefined;
      return;
    }
  }
  if (/finished|completed|exited|canceled/i.test(rawContent)) {
    const firstRunning = [...tasks.values()].find(
      (t) => t.status === 'running',
    );
    if (firstRunning) {
      firstRunning.status = killed
        ? 'killed'
        : exitCode !== undefined && exitCode !== 0
          ? 'failed'
          : 'completed';
      firstRunning.completedAt = completedAt;
      if (exitCode !== undefined) firstRunning.exitCode = exitCode;
      firstRunning.currentActivity = undefined;
    }
  }
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}
