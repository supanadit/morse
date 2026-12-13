import type { EngineReadHistoryOptions, EngineSessionHistory } from '@morse/core';
import type { SessionMessage, SessionTraceStep } from '@morse/protocol';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function readPiSessionHistory(
  sessionId: string,
  options?: EngineReadHistoryOptions,
): EngineSessionHistory | undefined {
  const filePath = resolvePiJsonlPath(sessionId, options?.file);
  if (!filePath) {
    return undefined;
  }

  const raw = readFileSync(filePath, 'utf8');
  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let currentModelId: string | undefined;
  let currentThinkingLevel: string | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();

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
    if (type !== 'message') {
      continue;
    }

    const msg = entry['message'] as Record<string, unknown> | undefined;
    if (!msg) continue;
    const role = msg['role'];
    const createdAt = asString(entry['timestamp']) ?? new Date().toISOString();
    const id = asString(entry['id']) ?? `pi-${messages.length}`;

    if (role === 'user') {
      const text = extractText(msg['content']);
      if (text) {
        currentAssistant = undefined;
        messages.push({ id, role: 'user', text, createdAt });
      }
      continue;
    }

    if (role === 'assistant') {
      if (!currentAssistant) {
        currentAssistant = { id, role: 'assistant', text: '', createdAt };
        messages.push(currentAssistant);
      }

      const content = msg['content'];
      if (typeof content === 'string') {
        appendText(currentAssistant, content);
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b['type'] === 'text' && typeof b['text'] === 'string') {
            appendText(currentAssistant, b['text']);
          } else if (
            b['type'] === 'thinking' &&
            typeof b['thinking'] === 'string' &&
            b['thinking'].trim()
          ) {
            const thought = b['thinking'];
            currentAssistant.thinking =
              (currentAssistant.thinking ? `${currentAssistant.thinking}\n` : '') +
              thought;
            if (!currentAssistant.steps) currentAssistant.steps = [];
            currentAssistant.steps.push({
              id: `${id}-thought-${currentAssistant.steps.length}`,
              kind: 'thought',
              title: 'Thinking',
              preview: summarize(thought),
              content: thought,
              status: 'completed',
            });
          } else if (b['type'] === 'toolCall') {
            const toolId =
              asString(b['id']) ??
              `${id}-tool-${currentAssistant.steps?.length ?? 0}`;
            const toolName = asString(b['name']) ?? 'Tool';
            const preview = summarizeInput(b['arguments']);
            const step: SessionTraceStep = {
              id: toolId,
              kind: 'tool',
              title: formatToolTitle(toolName),
              ...(preview ? { preview } : {}),
              status: 'completed',
            };
            if (!currentAssistant.steps) currentAssistant.steps = [];
            currentAssistant.steps.push(step);
            toolStepById.set(toolId, step);
          }
        }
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
        if (out) {
          step.content = out;
        }
      }
    }
  }

  return {
    messages,
    currentModelId,
    currentThinkingLevel,
  };
}

function resolvePiJsonlPath(
  sessionId: string,
  file?: string,
): string | undefined {
  const direct = file ?? sessionId;
  if (direct && direct.endsWith('.jsonl') && existsSync(direct)) {
    return direct;
  }

  const sessionsRoot = join(homedir(), '.pi', 'agent', 'sessions');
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

function appendText(message: SessionMessage, chunk: string): void {
  if (!chunk) return;
  if (
    message.text.length > 0 &&
    !message.text.endsWith('\n') &&
    !chunk.startsWith('\n')
  ) {
    message.text += '\n\n';
  }
  message.text += chunk;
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
