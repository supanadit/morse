import { asObject, asString } from './json.js';

/**
 * Collapses whitespace and truncates text to a single-line preview.
 */
export function summarizeText(text: string, maxLength = 140): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, maxLength);
}

/**
 * Extracts concatenated text from a string or an array of `{ type: 'text', text }` blocks.
 */
export function extractBlockText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    const rec = asObject(item);
    if (rec?.['type'] === 'text' && typeof rec['text'] === 'string') {
      parts.push(rec['text']);
    }
  }
  return parts.join('\n').trim();
}

/**
 * Pretty-prints tool arguments/input for trace step inspection.
 */
export function formatToolInput(input: unknown): string | undefined {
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

const PREFERRED_TOOL_INPUT_KEYS = [
  'command',
  'CommandLine',
  'path',
  'file_path',
  'filePath',
  'query',
  'pattern',
  'url',
] as const;

/**
 * Builds a concise one-line preview of tool input arguments.
 */
export function summarizeToolInput(
  input: unknown,
  options?: { fallbackToJson?: boolean },
): string | undefined {
  if (typeof input === 'string' && input.trim()) {
    return summarizeText(input);
  }
  const obj = asObject(input);
  if (!obj) return undefined;
  for (const key of PREFERRED_TOOL_INPUT_KEYS) {
    const preferred = asString(obj[key]);
    if (preferred) return summarizeText(preferred);
  }
  if (options?.fallbackToJson === false) {
    return undefined;
  }
  try {
    const json = JSON.stringify(obj);
    return json && json !== '{}' ? summarizeText(json) : undefined;
  } catch {
    return undefined;
  }
}

const TOOL_TITLE_ALIASES: Readonly<Record<string, string>> = {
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

/**
 * Normalizes common tool names into concise trace step titles.
 */
export function formatToolTitle(name: string): string {
  return (
    TOOL_TITLE_ALIASES[name.toLowerCase()] ??
    name.charAt(0).toUpperCase() + name.slice(1)
  );
}
