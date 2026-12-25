import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { SessionMessage, SessionTraceStep } from '@morse/protocol';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';
import {
  JsonlSummaryCache,
  readJsonlHead,
  readJsonlTail,
} from '../jsonl-head.js';

const claudeSummaryCache = new JsonlSummaryCache<EngineSessionSummary | undefined>();

export function resolveClaudeConfigDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['CLAUDE_CONFIG_DIR']?.trim();
  return custom || join(resolveHomeDir(env), '.claude');
}

export function resolveClaudeProjectsRoot(
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(resolveClaudeConfigDir(env), 'projects');
}

export function resolveClaudeSessionJsonlPath(
  sessionId: string,
  file?: string,
  env?: NodeJS.ProcessEnv,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const projectsRoot = resolveClaudeProjectsRoot(env);
  if (!existsSync(projectsRoot)) {
    return undefined;
  }

  const fileName = `${sessionId}.jsonl`;
  for (const projectDir of readdirSync(projectsRoot)) {
    const candidate = join(projectsRoot, projectDir, fileName);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * Reads a Claude Code local JSONL session transcript from
 * `~/.claude/projects/<project>/<sessionId>.jsonl` into a normalized
 * {@link EngineSessionHistory}.
 */
export function readClaudeSessionHistory(
  sessionId: string,
  options?: EngineReadHistoryOptions & { env?: NodeJS.ProcessEnv },
): EngineSessionHistory | undefined {
  const filePath = resolveClaudeSessionJsonlPath(
    sessionId,
    options?.file,
    options?.env,
  );
  if (!filePath) {
    return undefined;
  }

  const raw = readFileSync(filePath, 'utf8');
  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let currentModelId: string | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  let totalInput = 0;
  let totalOutput = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let hasUsage = false;

  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    if (entry['isMeta'] === true) continue;
    const type = asString(entry['type']);
    const message = asRecord(entry['message']);
    if (!message || (type !== 'user' && type !== 'assistant')) {
      continue;
    }

    const createdAt = asString(entry['timestamp']) ?? new Date().toISOString();
    const id = asString(entry['uuid']) ?? `claude-${messages.length}`;
    const content = message['content'];

    if (type === 'user') {
      const toolResults = extractToolResults(content);
      for (const tr of toolResults) {
        const step = toolStepById.get(tr.toolUseId);
        if (step) {
          step.status = tr.isError ? 'failed' : 'completed';
          if (tr.output) step.output = tr.output;
        }
      }

      const text = extractTextContent(content);
      if (text) {
        currentAssistant = undefined;
        messages.push({
          id,
          role: 'user',
          text,
          createdAt,
        });
      }
      continue;
    }

    // assistant
    const model = asString(message['model']);
    if (model) currentModelId = model;

    const usage = asRecord(message['usage']);
    if (usage) {
      const inp = asNumber(usage['input_tokens']);
      const out = asNumber(usage['output_tokens']);
      const cr = asNumber(usage['cache_read_input_tokens']);
      const cw = asNumber(usage['cache_creation_input_tokens']);
      if (inp !== undefined || out !== undefined) {
        hasUsage = true;
        if (inp !== undefined) totalInput += inp;
        if (out !== undefined) totalOutput += out;
        if (cr !== undefined) totalCacheRead += cr;
        if (cw !== undefined) totalCacheWrite += cw;
      }
    }

    if (!currentAssistant) {
      currentAssistant = {
        id,
        role: 'assistant',
        text: '',
        createdAt,
      };
      messages.push(currentAssistant);
    }

    if (typeof content === 'string') {
      if (content.trim()) {
        appendAssistantTextSegment(currentAssistant, content);
      }
      continue;
    }

    if (!Array.isArray(content)) continue;
    for (const block of content) {
      const rec = asRecord(block);
      if (!rec) continue;
      const blockType = asString(rec['type']);
      if (blockType === 'text') {
        const text = typeof rec['text'] === 'string' ? rec['text'] : '';
        if (text) appendAssistantTextSegment(currentAssistant, text);
      } else if (blockType === 'thinking') {
        const thought =
          typeof rec['thinking'] === 'string' ? rec['thinking'] : '';
        if (thought) {
          currentAssistant.thinking =
            (currentAssistant.thinking ?? '') + thought;
          appendAssistantStepSegment(currentAssistant, {
            id: `${id}-thought-${currentAssistant.steps?.length ?? 0}`,
            kind: 'thought',
            title: 'Thinking',
            content: thought,
            preview: summarize(thought),
            status: 'completed',
          });
        }
      } else if (blockType === 'tool_use') {
        const toolId =
          asString(rec['id']) ??
          `${id}-tool-${currentAssistant.steps?.length ?? 0}`;
        const name = asString(rec['name']) ?? 'Tool';
        const input = rec['input'];
        const step: SessionTraceStep = {
          id: toolId,
          kind: 'tool',
          title: name,
          ...(summarizeInput(input) ? { preview: summarizeInput(input) } : {}),
          ...(formatInput(input) ? { input: formatInput(input) } : {}),
          status: 'completed',
        };
        toolStepById.set(toolId, step);
        appendAssistantStepSegment(currentAssistant, step);
      }
    }
  }

  if (messages.length === 0) {
    return undefined;
  }

  return {
    messages,
    ...(currentModelId ? { currentModelId } : {}),
    ...(hasUsage
      ? {
          usage: {
            inputTokens: totalInput || undefined,
            outputTokens: totalOutput || undefined,
            cacheReadTokens: totalCacheRead || undefined,
            cacheWriteTokens: totalCacheWrite || undefined,
          },
        }
      : {}),
  };
}

/**
 * Lists persisted Claude Code sessions under `~/.claude/projects`.
 */
export function listClaudeSessions(
  options?: EngineSessionListOptions,
  env?: NodeJS.ProcessEnv,
): EngineSessionSummary[] {
  const projectsRoot = resolveClaudeProjectsRoot(env);
  if (!existsSync(projectsRoot)) {
    return [];
  }

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const projectDir of readdirSync(projectsRoot)) {
    const folder = join(projectsRoot, projectDir);
    let files: string[];
    try {
      files = readdirSync(folder);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith('.jsonl') || file.startsWith('agent-')) continue;
      const fullPath = join(folder, file);
      const summary = readClaudeSessionSummary(fullPath, file);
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

function readClaudeSessionSummary(
  filePath: string,
  fileName: string,
): EngineSessionSummary | undefined {
  const cached = claudeSummaryCache.get(filePath);
  if (cached.hit) {
    return cached.value;
  }

  const head = readJsonlHead(filePath);
  if (!head) {
    return undefined;
  }

  let sessionId = fileName.slice(0, -'.jsonl'.length);
  let cwd = '';
  let title: string | undefined;
  let updatedAt: string | undefined;

  for (const line of head.lines) {
    if (!line.trim()) continue;
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }

    const sid = asString(record['sessionId']);
    if (sid) sessionId = sid;
    const recordCwd = asString(record['cwd']);
    if (recordCwd && !cwd) cwd = recordCwd;
    const ts = asString(record['timestamp']);
    if (ts) updatedAt = ts;

    if (!title && record['type'] === 'user' && record['isMeta'] !== true) {
      const msg = asRecord(record['message']);
      const text = extractTextContent(msg?.['content']);
      if (text) title = summarize(text);
    }
  }

  if (head.truncated) {
    for (const line of readJsonlTail(filePath, head.size)) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line) as Record<string, unknown>;
        const ts = asString(record['timestamp']);
        if (ts) updatedAt = ts;
      } catch {
        continue;
      }
    }
  }

  if (!updatedAt) {
    updatedAt = new Date(head.mtimeMs).toISOString();
  }

  const summary: EngineSessionSummary = {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
  claudeSummaryCache.set(filePath, head.mtimeMs, head.size, summary);
  return summary;
}

function extractTextContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const rec = asRecord(item);
    if (rec?.['type'] === 'text' && typeof rec['text'] === 'string') {
      parts.push(rec['text']);
    }
  }
  return parts.join('\n').trim();
}

function extractToolResults(
  content: unknown,
): Array<{ toolUseId: string; isError: boolean; output?: string }> {
  if (!Array.isArray(content)) return [];
  const results: Array<{ toolUseId: string; isError: boolean; output?: string }> =
    [];
  for (const item of content) {
    const rec = asRecord(item);
    if (rec?.['type'] !== 'tool_result') continue;
    const toolUseId = asString(rec['tool_use_id']);
    if (!toolUseId) continue;
    const output = extractTextContent(rec['content']);
    results.push({
      toolUseId,
      isError: rec['is_error'] === true,
      ...(output ? { output } : {}),
    });
  }
  return results;
}

function formatInput(input: unknown): string | undefined {
  if (typeof input === 'string' && input.trim()) return input.trim();
  if (!input || typeof input !== 'object') return undefined;
  try {
    const json = JSON.stringify(input, null, 2);
    return json && json !== '{}' ? json : undefined;
  } catch {
    return undefined;
  }
}

function summarizeInput(input: unknown): string | undefined {
  const obj = asRecord(input);
  if (!obj) return undefined;
  const preferred =
    asString(obj['command']) ??
    asString(obj['file_path']) ??
    asString(obj['path']) ??
    asString(obj['pattern']) ??
    asString(obj['query']);
  return preferred ? summarize(preferred) : undefined;
}

function summarize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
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

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? value
    : undefined;
}
