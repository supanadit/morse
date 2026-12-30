import { randomUUID } from 'node:crypto';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  formatToolTitle,
  trailingThoughtStep,
} from '@morse/core';
import type {
  CompletedThoughtDelta,
  FinalizedStepUpdate,
  PromptAttachment,
  SessionActivity,
  SessionMessage,
  SessionMessageDelta,
  SessionTraceStep,
  SessionUsage,
  TraceStepStatus,
} from '@morse/protocol';

export interface UsageUpdateTarget {
  usage?: Partial<SessionUsage>;
  sawContextUsedInTurn?: boolean;
}

/**
 * Flips every `running` trace step of the trailing assistant message to
 * `status` and returns the delta that patches already-sent steps, or
 * `undefined` when nothing was running.
 */
export function finalizeRunningSteps(
  messages: readonly SessionMessage[],
  status: TraceStepStatus,
  nowMs = Date.now(),
): SessionMessageDelta | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'assistant' || !last.steps) {
    return undefined;
  }

  const updates: FinalizedStepUpdate[] = [];
  for (const step of last.steps) {
    if (step.status !== 'running') continue;
    step.status = status;
    if (step.startedAt !== undefined && step.durationMs === undefined) {
      step.durationMs = Math.max(0, nowMs - step.startedAt);
    }
    updates.push({
      id: step.id,
      status,
      ...(step.durationMs !== undefined
        ? { durationMs: step.durationMs }
        : {}),
    });
  }

  if (updates.length === 0) {
    return undefined;
  }
  return { kind: 'finalize_steps', messageId: last.id, updates };
}

export function extractUpdateKind(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const kind = record['sessionUpdate'] ?? record['type'];
  return typeof kind === 'string' ? kind : undefined;
}

export function extractUpdateImage(
  payload: unknown,
): PromptAttachment | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as Record<string, unknown>;
  const content = record['content'];
  if (!content || typeof content !== 'object') {
    return undefined;
  }
  const c = content as Record<string, unknown>;
  if (c['type'] !== 'image' || typeof c['data'] !== 'string' || !c['data']) {
    return undefined;
  }
  const mimeType =
    typeof c['mimeType'] === 'string' && c['mimeType'].trim()
      ? c['mimeType'].trim()
      : 'image/png';
  const ext = mimeType.split('/')[1]?.split('+')[0] || 'png';
  return {
    id: `replay-img-${randomUUID()}`,
    name: `image.${ext}`,
    mimeType,
    size: Math.floor((c['data'].length * 3) / 4),
    dataUrl: `data:${mimeType};base64,${c['data']}`,
  };
}

export function extractUpdateText(payload: unknown): string | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }

  const record = payload as Record<string, unknown>;
  if (typeof record['text'] === 'string') {
    return record['text'];
  }

  const content = record['content'];
  if (
    content &&
    typeof content === 'object' &&
    typeof (content as Record<string, unknown>)['text'] === 'string'
  ) {
    return (content as Record<string, unknown>)['text'] as string;
  }

  return undefined;
}

export function appendAssistantText(
  message: SessionMessage,
  chunk: string,
): void {
  appendAssistantTextSegment(message, chunk);
}

export function cloneMessage(message: SessionMessage): SessionMessage {
  return {
    ...message,
    ...(message.steps ? { steps: message.steps.map((s) => ({ ...s })) } : {}),
    ...(message.segments
      ? {
          segments: message.segments.map((seg) =>
            seg.kind === 'steps'
              ? { kind: 'steps', steps: seg.steps.map((s) => ({ ...s })) }
              : { ...seg },
          ),
        }
      : {}),
  };
}

/**
 * Projects a message for wire transport, omitting redundant `steps` and
 * `thinking` fields when `segments` already holds the complete ordered trace
 * steps and thought bodies (avoids 2x-3x JSON duplication on long turns).
 */
export function compactMessageForWire(message: SessionMessage): SessionMessage {
  if (!message.segments || message.segments.length === 0) {
    return cloneMessage(message);
  }
  const hasThoughtSegment = message.segments.some(
    (seg) =>
      seg.kind === 'steps' && seg.steps.some((step) => step.kind === 'thought'),
  );
  const { steps: _steps, thinking, ...rest } = message;
  return {
    ...rest,
    ...(!hasThoughtSegment && thinking !== undefined ? { thinking } : {}),
    segments: message.segments.map((seg) =>
      seg.kind === 'steps'
        ? { kind: 'steps', steps: seg.steps.map((s) => ({ ...s })) }
        : { ...seg },
    ),
  };
}

export function markRunningThoughtsCompleted(
  message: SessionMessage,
  nowMs?: number,
): CompletedThoughtDelta[] {
  if (!message.steps) return [];
  const completed: CompletedThoughtDelta[] = [];
  for (const step of message.steps) {
    if (step.kind === 'thought' && step.status === 'running') {
      step.status = 'completed';
      if (
        step.startedAt !== undefined &&
        step.durationMs === undefined &&
        nowMs !== undefined
      ) {
        step.durationMs = Math.max(0, nowMs - step.startedAt);
      }
      completed.push({
        id: step.id,
        ...(step.durationMs !== undefined
          ? { durationMs: step.durationMs }
          : {}),
      });
    }
  }
  return completed;
}

export function appendThoughtStep(
  message: SessionMessage,
  chunk: string,
  status: TraceStepStatus = 'completed',
  nowMs?: number,
): SessionTraceStep {
  const last = trailingThoughtStep(message);
  if (last) {
    last.content = (last.content ?? '') + chunk;
    last.preview = summarizeLine(last.content);
    last.status = status;
    if (last.startedAt === undefined && nowMs !== undefined) {
      last.startedAt = nowMs;
    }
    return last;
  }
  const created: SessionTraceStep = {
    id: randomUUID(),
    kind: 'thought',
    title: 'Thinking',
    content: chunk,
    preview: summarizeLine(chunk),
    ...(nowMs !== undefined ? { startedAt: nowMs } : {}),
    status,
  };
  appendAssistantStepSegment(message, created);
  return created;
}

export function upsertToolStep(
  message: SessionMessage,
  payload: unknown,
  isInitial: boolean,
  nowMs?: number,
): SessionTraceStep {
  const record =
    payload && typeof payload === 'object'
      ? (payload as Record<string, unknown>)
      : {};
  const toolId =
    asNonEmptyString(record['toolCallId']) ??
    asNonEmptyString(record['id']) ??
    randomUUID();
  const existing = message.steps?.find(
    (s) => s.kind === 'tool' && s.id === toolId,
  );

  const { title, preview } = extractToolTitleAndPreview(record);
  const status = parseToolStatus(record['status'], isInitial);
  const inputText = extractToolInputText(record);
  const output = extractToolOutput(record);

  if (existing) {
    if (
      title &&
      (existing.title === 'Tool' || title.length < existing.title.length)
    ) {
      existing.title = title;
    }
    if (
      preview &&
      (!existing.preview ||
        existing.preview.includes('partialArgs') ||
        preview.length > existing.preview.length)
    ) {
      existing.preview = preview;
    }
    if (
      inputText &&
      (!existing.input ||
        existing.input.includes('"partialArgs"') ||
        (!inputText.includes('"partialArgs"') &&
          inputText.length >= existing.input.length))
    ) {
      existing.input = inputText;
    }
    if (output.text) {
      if (output.mode === 'append') {
        existing.output = (existing.output ?? '') + output.text;
      } else {
        existing.output = output.text;
      }
    }
    if (output.exitCode !== undefined && output.exitCode !== 0) {
      const currentOut = existing.output ?? '';
      if (!currentOut.includes('Command exited with code')) {
        existing.output =
          (currentOut ? `${currentOut}\n\n` : '') +
          `Command exited with code ${output.exitCode}`;
      }
    }
    if (status) {
      existing.status = status;
      if (
        (status === 'completed' || status === 'failed') &&
        existing.startedAt !== undefined &&
        existing.durationMs === undefined &&
        nowMs !== undefined
      ) {
        existing.durationMs = Math.max(0, nowMs - existing.startedAt);
      }
    }
    return existing;
  }

  let initialOutput = output.text;
  if (output.exitCode !== undefined && output.exitCode !== 0) {
    const base = initialOutput ?? '';
    if (!base.includes('Command exited with code')) {
      initialOutput =
        (base ? `${base}\n\n` : '') +
        `Command exited with code ${output.exitCode}`;
    }
  }

  const resolvedStatus = status ?? 'running';
  const step: SessionTraceStep = {
    id: toolId,
    kind: 'tool',
    title: title ?? 'Tool',
    ...(preview ? { preview } : {}),
    ...(inputText ? { input: inputText } : {}),
    ...(initialOutput ? { output: initialOutput } : {}),
    ...(nowMs !== undefined ? { startedAt: nowMs } : {}),
    status: resolvedStatus,
  };
  appendAssistantStepSegment(message, step);
  return step;
}

export function applyUsageUpdate(
  target: UsageUpdateTarget,
  payload: unknown,
): void {
  if (!payload || typeof payload !== 'object') return;
  const record = payload as Record<string, unknown>;
  const current: Partial<SessionUsage> = { ...(target.usage ?? {}) };

  const used = asFiniteNumber(record['used']);
  const size = asFiniteNumber(record['size']);
  if (used !== undefined) {
    current.contextTokens = used;
    target.sawContextUsedInTurn = true;
  }
  if (size !== undefined && size > 0) current.contextWindow = size;

  const costObj = record['cost'] as Record<string, unknown> | undefined;
  const costAmount = asFiniteNumber(costObj?.['amount'] ?? record['cost']);
  if (costAmount !== undefined) {
    current.cost = costAmount;
  }

  const nested = record['usage'] as Record<string, unknown> | undefined;
  if (nested && typeof nested === 'object') {
    const inp = asFiniteNumber(nested['inputTokens'] ?? nested['input']);
    const out = asFiniteNumber(nested['outputTokens'] ?? nested['output']);
    const thought = asFiniteNumber(
      nested['thoughtTokens'] ?? nested['reasoningTokens'],
    );
    const cacheRead = asFiniteNumber(
      nested['cachedReadTokens'] ?? nested['cacheReadTokens'],
    );
    const cacheWrite = asFiniteNumber(
      nested['cachedWriteTokens'] ?? nested['cacheWriteTokens'],
    );
    const total = asFiniteNumber(nested['totalTokens']);

    if (inp !== undefined) current.inputTokens = (current.inputTokens ?? 0) + inp;
    if (out !== undefined) current.outputTokens = (current.outputTokens ?? 0) + out;
    if (thought !== undefined) {
      current.reasoningTokens = (current.reasoningTokens ?? 0) + thought;
    }
    if (cacheRead !== undefined) {
      current.cacheReadTokens = (current.cacheReadTokens ?? 0) + cacheRead;
    }
    if (cacheWrite !== undefined) {
      current.cacheWriteTokens = (current.cacheWriteTokens ?? 0) + cacheWrite;
    }
    if (used === undefined && !target.sawContextUsedInTurn) {
      const ctx =
        inp !== undefined || cacheRead !== undefined || cacheWrite !== undefined
          ? (inp ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0)
          : (total ?? 0);
      if (ctx > 0) {
        current.contextTokens = ctx;
      }
    }
  }

  target.usage = current;
}

export function deriveExternalActivity(
  sessionId: string,
  lastMessage: SessionMessage | undefined,
): SessionActivity {
  const lastStep = lastMessage?.steps?.at(-1);
  if (lastStep?.status === 'running') {
    if (lastStep.kind === 'tool') {
      return {
        sessionId,
        status: 'tool',
        detail: lastStep.title
          ? `Running ${lastStep.title}...`
          : 'Running tool...',
      };
    }
    return {
      sessionId,
      status: 'thinking',
      detail: 'Thinking...',
    };
  }
  return {
    sessionId,
    status: 'thinking',
    detail: 'Working...',
  };
}

function extractToolTitleAndPreview(record: Record<string, unknown>): {
  title?: string;
  preview?: string;
} {
  const rawTitle = asNonEmptyString(record['title']);
  const rawName = asNonEmptyString(record['name']);
  const rawKind = asNonEmptyString(record['kind']);
  const inputSummary = extractToolInputSummary(record['rawInput']);

  const shortKind = rawName ?? (rawKind ? formatToolTitle(rawKind) : undefined);

  if (rawTitle && (rawTitle.length > 28 || rawTitle.includes(' '))) {
    const firstWord = rawTitle.split(/\s+/)[0] ?? '';
    const isShortActionPrefix =
      firstWord.length <= 14 &&
      /^[a-zA-Z_-]+$/.test(firstWord) &&
      [
        'read',
        'edit',
        'write',
        'run',
        'bash',
        'grep',
        'glob',
        'find',
        'search',
        'delete',
      ].includes(firstWord.toLowerCase());
    if (isShortActionPrefix) {
      const rest = rawTitle.slice(firstWord.length).trim();
      return {
        title: capitalize(firstWord),
        preview: summarizeLine(rest || inputSummary || ''),
      };
    }
    return {
      title: shortKind ?? 'Run',
      preview: summarizeLine(rawTitle),
    };
  }

  const title = rawTitle ?? shortKind;
  const preview =
    inputSummary && inputSummary !== title ? inputSummary : undefined;
  return {
    ...(title ? { title: capitalize(title) } : {}),
    ...(preview ? { preview } : {}),
  };
}

function capitalize(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function parseToolStatus(
  raw: unknown,
  isInitial: boolean,
): TraceStepStatus | undefined {
  if (typeof raw !== 'string') {
    return isInitial ? 'running' : undefined;
  }
  const lower = raw.toLowerCase();
  if (lower === 'completed' || lower === 'done' || lower === 'success') {
    return 'completed';
  }
  if (
    lower === 'failed' ||
    lower === 'error' ||
    lower === 'cancelled' ||
    lower === 'canceled'
  ) {
    return 'failed';
  }
  return 'running';
}

function extractToolInputSummary(rawInput: unknown): string | undefined {
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return summarizeLine(rawInput);
  }
  if (!rawInput || typeof rawInput !== 'object') {
    return undefined;
  }
  const obj = rawInput as Record<string, unknown>;
  const preferred =
    asNonEmptyString(obj['command']) ??
    asNonEmptyString(obj['CommandLine']) ??
    asNonEmptyString(obj['path']) ??
    asNonEmptyString(obj['file_path']) ??
    asNonEmptyString(obj['query']) ??
    asNonEmptyString(obj['url']);
  if (preferred) {
    return summarizeLine(preferred);
  }
  try {
    const json = JSON.stringify(obj);
    return json && json !== '{}' ? summarizeLine(json) : undefined;
  } catch {
    return undefined;
  }
}

function extractToolInputText(
  record: Record<string, unknown>,
): string | undefined {
  const rawInput = record['rawInput'];
  if (typeof rawInput === 'string' && rawInput.trim()) {
    return rawInput.trim();
  }
  if (rawInput && typeof rawInput === 'object') {
    try {
      const json = JSON.stringify(rawInput, null, 2);
      if (json && json !== '{}') {
        return json;
      }
    } catch {
      // ignore
    }
  }
  const rawTitle = asNonEmptyString(record['title']);
  const rawKind = asNonEmptyString(record['kind'])?.toLowerCase();
  if (
    rawTitle &&
    (rawKind === 'execute' ||
      rawKind === 'shell' ||
      rawKind === 'bash' ||
      rawTitle.includes(' '))
  ) {
    return JSON.stringify({ command: rawTitle }, null, 2);
  }
  return undefined;
}

interface ExtractedToolOutput {
  text?: string;
  mode: 'replace' | 'append';
  exitCode?: number;
}

function extractToolOutput(
  record: Record<string, unknown>,
): ExtractedToolOutput {
  const meta = record['_meta'];
  let exitCode: number | undefined;
  if (meta && typeof meta === 'object') {
    const metaObj = meta as Record<string, unknown>;
    const termExit = metaObj['terminal_exit'];
    if (termExit && typeof termExit === 'object') {
      const code = (termExit as Record<string, unknown>)['exit_code'];
      if (typeof code === 'number' && Number.isFinite(code)) {
        exitCode = code;
      }
    }
    const termOut = metaObj['terminal_output'];
    if (termOut && typeof termOut === 'object') {
      const data = (termOut as Record<string, unknown>)['data'];
      if (typeof data === 'string' && data.length > 0) {
        return { text: data, mode: 'append', exitCode };
      }
    }
  }

  const rawOutput = record['rawOutput'];
  if (typeof rawOutput === 'string' && rawOutput.trim()) {
    return { text: rawOutput.trim(), mode: 'replace', exitCode };
  }
  if (rawOutput && typeof rawOutput === 'object') {
    const rawObj = rawOutput as Record<string, unknown>;
    if (Array.isArray(rawObj['content'])) {
      const parts: string[] = [];
      for (const item of rawObj['content']) {
        if (
          item &&
          typeof item === 'object' &&
          (item as Record<string, unknown>)['type'] === 'text' &&
          typeof (item as Record<string, unknown>)['text'] === 'string'
        ) {
          parts.push((item as Record<string, unknown>)['text'] as string);
        }
      }
      if (parts.length > 0) {
        const joined = parts.join('\n').trim();
        if (joined) {
          return { text: joined, mode: 'replace', exitCode };
        }
      }
    }
    const details = rawObj['details'];
    if (
      details &&
      typeof details === 'object' &&
      typeof (details as Record<string, unknown>)['diff'] === 'string'
    ) {
      const diff = (
        (details as Record<string, unknown>)['diff'] as string
      ).trim();
      if (diff) {
        return { text: diff, mode: 'replace', exitCode };
      }
    }
    try {
      const json = JSON.stringify(rawOutput, null, 2);
      if (json && json !== '{}') {
        return { text: json, mode: 'replace', exitCode };
      }
    } catch {
      // ignore
    }
  }

  const content = record['content'];
  if (Array.isArray(content)) {
    const texts: string[] = [];
    for (const item of content) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      if (obj['type'] === 'diff') {
        const diffText = formatAcpDiffBlock(obj);
        if (diffText) texts.push(diffText);
        continue;
      }
      const inner = obj['content'];
      if (
        inner &&
        typeof inner === 'object' &&
        typeof (inner as Record<string, unknown>)['text'] === 'string'
      ) {
        texts.push((inner as Record<string, unknown>)['text'] as string);
      } else if (typeof obj['text'] === 'string') {
        texts.push(obj['text'] as string);
      }
    }
    if (texts.length > 0) {
      return { text: texts.join('\n').trim(), mode: 'replace', exitCode };
    }
  }
  return { mode: 'replace', exitCode };
}

function formatAcpDiffBlock(diff: Record<string, unknown>): string | undefined {
  const path = asNonEmptyString(diff['path']);
  const oldText =
    typeof diff['oldText'] === 'string' ? diff['oldText'] : undefined;
  const newText =
    typeof diff['newText'] === 'string' ? diff['newText'] : undefined;
  if (oldText === undefined && newText === undefined) {
    return undefined;
  }
  const header = path ? `--- ${path}\n+++ ${path}` : '';
  const body =
    oldText === null || oldText === undefined
      ? (newText ?? '')
      : `--- old\n${oldText}\n+++ new\n${newText ?? ''}`;
  return header ? `${header}\n${body}` : body;
}

function summarizeLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
