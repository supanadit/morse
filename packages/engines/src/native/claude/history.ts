import {
  type EngineReadHistoryOptions,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type {} from '@morse/protocol';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';
import {
  HistorySnapshotCache,
  JsonlSummaryCache,
  SessionPathCache,
  readJsonlHead,
  readJsonlTail,
} from '../shared/jsonl.js';
import { TranscriptBuilder } from '../shared/transcript-builder.js';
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
const claudeHistoryCache = new HistorySnapshotCache<EngineSessionHistory>();
const claudePathCache = new SessionPathCache();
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

  return claudePathCache.resolve(projectsRoot, sessionId, () => {
    const fileName = `${sessionId}.jsonl`;
    for (const projectDir of readdirSync(projectsRoot)) {
      const candidate = join(projectsRoot, projectDir, fileName);
      if (existsSync(candidate)) {
        return candidate;
      }
    }
    return undefined;
  });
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

  return claudeHistoryCache.read(
    filePath,
    ({ mtimeMs }, raw) => parseClaudeSessionHistory(raw, mtimeMs),
    (history) => history.streaming !== true,
  );
}

function parseClaudeSessionHistory(
  raw: string,
  mtimeMs: number,
): EngineSessionHistory | undefined {
  const transcript = new TranscriptBuilder({
    mtimeMs,
    streamingWindowMs: CLAUDE_ACTIVE_TOOL_WINDOW_MS,
  });
  const bgToolCallIds = new Map<string, string>();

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
    const id = asString(entry['uuid']) ?? `claude-${transcript.messages.length}`;
    const content = message['content'];

    if (type === 'user') {
      const toolResults = extractToolResults(content);
      for (const tr of toolResults) {
        const step = transcript.resolveToolStep(tr.toolUseId);
        if (step) {
          step.status = tr.isError ? 'failed' : 'completed';
          if (tr.output) step.output = tr.output;
        }
        const bgKey = bgToolCallIds.get(tr.toolUseId);
        const task = bgKey ? transcript.backgroundTask(bgKey) : undefined;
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
              transcript.addBackgroundTask(taskIdMatch[1], task);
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

      const text = extractTextContent(content);
      if (text) {
        const taskNotice = parseClaudeTaskNotification(text);
        if (taskNotice) {
          const target =
            (taskNotice.taskId
              ? transcript.backgroundTask(taskNotice.taskId)
              : undefined) ??
            transcript
              .backgroundTaskValues()
              .find((task) => task.status === 'running');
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
          transcript.pushSystem({
            id,
            createdAt,
            systemKind: 'wake',
            text: taskNotice.text,
          });
          continue;
        }
        transcript.pushUser({ id, createdAt, text });
      }
      continue;
    }

    // assistant
    const model = asString(message['model']);
    if (model) transcript.currentModelId = model;

    const usage = asRecord(message['usage']);
    if (usage) {
      transcript.addUsage({
        inputTokens: asNumber(usage['input_tokens']),
        outputTokens: asNumber(usage['output_tokens']),
        cacheReadTokens: asNumber(usage['cache_read_input_tokens']),
        cacheWriteTokens: asNumber(usage['cache_creation_input_tokens']),
      });
    }

    const assistant = transcript.ensureAssistant({ id, createdAt });

    if (typeof content === 'string') {
      if (content.trim()) {
        transcript.appendAssistantText(content);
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
        if (text) {
          transcript.appendAssistantText(text);
        }
      } else if (blockType === 'thinking') {
        const thought =
          typeof rec['thinking'] === 'string' ? rec['thinking'] : '';
        if (thought) {
          transcript.appendAssistantThought(thought, {
            id: `${id}-thought-${assistant.steps?.length ?? 0}`,
          });
        }
      } else if (blockType === 'tool_use') {
        const toolId =
          asString(rec['id']) ??
          `${id}-tool-${assistant.steps?.length ?? 0}`;
        const name = asString(rec['name']) ?? 'Tool';
        const input = rec['input'];
        const preview = summarizeInput(input);
        const formattedInput = formatInput(input);
        transcript.addToolStep(toolId, {
          id: toolId,
          kind: 'tool',
          title: name,
          ...(preview ? { preview } : {}),
          ...(formattedInput ? { input: formattedInput } : {}),
          status: 'running',
        });

        const inputRec = asRecord(input);
        if (inputRec?.['run_in_background'] === true) {
          const isAgent =
            name.toLowerCase() === 'agent' || name.toLowerCase() === 'task';
          const desc = asString(inputRec['description'])?.trim();
          const cmd =
            asString(inputRec['command'])?.trim() ??
            asString(inputRec['prompt'])?.trim();
          transcript.addBackgroundTask(toolId, {
            id: `claude-bg-${toolId}`,
            kind: isAgent ? 'subagent' : 'process',
            title: desc || (cmd ? summarize(cmd) : name),
            ...(cmd && cmd !== desc ? { detail: summarize(cmd) } : {}),
            status: 'running',
            startedAt: createdAt,
            engineTaskId: toolId,
            currentActivity: isAgent
              ? 'Running subagent\u2026'
              : 'Running in background\u2026',
          });
          bgToolCallIds.set(toolId, toolId);
        }
      }
    }
  }

  return transcript.build();
}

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
