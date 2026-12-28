import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type {
  SessionBackgroundTask,
  SessionMessage,
  SessionTraceStep,
} from '@morse/protocol';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';
import {
  JsonlSummaryCache,
  readJsonlHead,
  readJsonlTail,
} from '../jsonl-head.js';
import {
  asFiniteNumber as asNumber,
  asObject as asRecord,
  asString,
} from '../shared/json.js';
import {
  formatToolInput as formatInput,
  summarizeText as summarize,
  summarizeToolInput,
} from '../shared/transcript.js';

const claudeSummaryCache = new JsonlSummaryCache<EngineSessionSummary | undefined>();
const CLAUDE_ACTIVE_TOOL_WINDOW_MS = 10 * 60_000;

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
  let currentModelId: string | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  const unmatchedToolIds = new Set<string>();
  const bgTasksById = new Map<string, SessionBackgroundTask>();
  const bgToolCallIds = new Map<string, string>();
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
        unmatchedToolIds.delete(tr.toolUseId);
        const step = toolStepById.get(tr.toolUseId);
        if (step) {
          step.status = tr.isError ? 'failed' : 'completed';
          if (tr.output) step.output = tr.output;
        }
        const bgKey = bgToolCallIds.get(tr.toolUseId);
        if (bgKey) {
          const task = bgTasksById.get(bgKey);
          if (task) {
            if (tr.isError) {
              task.status = 'failed';
              task.completedAt = createdAt;
              task.currentActivity = undefined;
            } else if (tr.output) {
              const taskIdMatch =
                /(?:task_id|agentId|id)["':\s=]+([a-zA-Z0-9_-]+)/i.exec(
                  tr.output,
                );
              if (taskIdMatch?.[1]) {
                task.engineTaskId = taskIdMatch[1];
                bgTasksById.set(taskIdMatch[1], task);
              }
              const logMatch =
                /(?:output_file|output file|log)[:\s]+([^\s\n]+)/i.exec(
                  tr.output,
                );
              if (logMatch?.[1]) {
                task.logPath = logMatch[1];
              }
            }
          }
        }
      }

      const text = extractTextContent(content);
      if (text) {
        const taskNotice = parseClaudeTaskNotification(text);
        if (taskNotice) {
          const target =
            (taskNotice.taskId ? bgTasksById.get(taskNotice.taskId) : undefined) ??
            [...bgTasksById.values()].find((t) => t.status === 'running');
          if (target) {
            const lowerStatus = taskNotice.status?.toLowerCase() ?? '';
            target.status =
              lowerStatus === 'failed' || lowerStatus === 'error'
                ? 'failed'
                : lowerStatus === 'killed' || lowerStatus === 'stopped'
                  ? 'killed'
                  : 'completed';
            target.completedAt = createdAt;
            target.currentActivity = undefined;
          }
          currentAssistant = undefined;
          messages.push({
            id,
            role: 'system',
            systemKind: 'wake',
            text: taskNotice.text,
            createdAt,
          });
          continue;
        }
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
          status: 'running',
        };
        toolStepById.set(toolId, step);
        unmatchedToolIds.add(toolId);
        appendAssistantStepSegment(currentAssistant, step);

        const inputRec = asRecord(input);
        if (inputRec?.['run_in_background'] === true) {
          const isAgent =
            name.toLowerCase() === 'agent' || name.toLowerCase() === 'task';
          const desc = asString(inputRec['description'])?.trim();
          const cmd =
            asString(inputRec['command'])?.trim() ??
            asString(inputRec['prompt'])?.trim();
          const task: SessionBackgroundTask = {
            id: `claude-bg-${toolId}`,
            kind: isAgent ? 'subagent' : 'process',
            title: desc || (cmd ? summarize(cmd) : name),
            ...(cmd && cmd !== desc ? { detail: summarize(cmd) } : {}),
            status: 'running',
            startedAt: createdAt,
            engineTaskId: toolId,
            currentActivity: isAgent ? 'Running subagent…' : 'Running in background…',
          };
          bgTasksById.set(toolId, task);
          bgToolCallIds.set(toolId, toolId);
        }
      }
    }
  }

  const streaming =
    unmatchedToolIds.size > 0 &&
    mtimeMs > 0 &&
    Date.now() - mtimeMs <= CLAUDE_ACTIVE_TOOL_WINDOW_MS;

  if (!streaming) {
    for (const toolId of unmatchedToolIds) {
      const step = toolStepById.get(toolId);
      if (step && step.status === 'running') {
        step.status = 'completed';
      }
    }
  }

  if (messages.length === 0) {
    return undefined;
  }

  const uniqueBgTasks = [...new Set(bgTasksById.values())];
  const runningBgCount = uniqueBgTasks.filter(
    (t) => t.status === 'running',
  ).length;

  return {
    messages,
    ...(currentModelId ? { currentModelId } : {}),
    ...(streaming ? { streaming: true } : {}),
    ...(runningBgCount > 0
      ? { backgroundActive: true, activeSubagents: runningBgCount }
      : {}),
    ...(uniqueBgTasks.length > 0 ? { backgroundTasks: uniqueBgTasks } : {}),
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

function parseClaudeTaskNotification(
  text: string,
): { text: string; taskId?: string; status?: string } | undefined {
  if (!text.includes('<task-notification>')) {
    return undefined;
  }
  const summary = /<summary>\s*([\s\S]*?)\s*<\/summary>/i.exec(text)?.[1]?.trim();
  const status = /<status>\s*([\s\S]*?)\s*<\/status>/i.exec(text)?.[1]?.trim();
  const taskId = /<task-id>\s*([\s\S]*?)\s*<\/task-id>/i.exec(text)?.[1]?.trim();
  const formatted = summary
    ? status
      ? `${summary} (${status})`
      : summary
    : taskId && status
      ? `Background task ${taskId}: ${status}`
      : status
        ? `Background task ${status}`
        : 'Background task notification';
  return {
    text: formatted,
    ...(taskId ? { taskId } : {}),
    ...(status ? { status } : {}),
  };
}

function summarizeInput(input: unknown): string | undefined {
  return summarizeToolInput(input, { fallbackToJson: false });
}
