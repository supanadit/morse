import { stat } from 'node:fs/promises';
import { extname, relative, resolve } from 'node:path';
import {
  extractPromptMentions,
  type EnginePromptMention,
} from '@morse/core';
import { resolveWithin, toPosixPath } from './workspace-files.js';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.ts': 'text/typescript',
  '.tsx': 'text/typescript',
  '.mts': 'text/typescript',
  '.cts': 'text/typescript',
  '.js': 'text/javascript',
  '.jsx': 'text/javascript',
  '.mjs': 'text/javascript',
  '.cjs': 'text/javascript',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.css': 'text/css',
  '.scss': 'text/x-scss',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.toml': 'text/plain',
  '.xml': 'application/xml',
  '.svg': 'image/svg+xml',
  '.py': 'text/x-python',
  '.go': 'text/x-go',
  '.rs': 'text/x-rust',
  '.java': 'text/x-java',
  '.kt': 'text/x-kotlin',
  '.php': 'text/x-php',
  '.rb': 'text/x-ruby',
  '.sh': 'text/x-shellscript',
  '.sql': 'text/x-sql',
  '.txt': 'text/plain',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

/**
 * Parses `@path` / `@dir/` / `@path:start-end` mentions from prompt text and
 * resolves ONLY those that safely exist inside `cwd`. Non-existent tokens such
 * as npm scopes (`@morse/core`) or handles (`@alice`) are ignored cleanly.
 */
export async function resolvePromptMentions(
  cwd: string,
  text: string,
): Promise<EnginePromptMention[]> {
  if (!cwd || !text || !text.includes('@')) {
    return [];
  }

  const parsed = extractPromptMentions(text);
  if (parsed.length === 0) {
    return [];
  }

  const root = resolve(cwd);
  const resolved: EnginePromptMention[] = [];

  for (const item of parsed) {
    let target: string;
    try {
      target = resolveWithin(root, item.path);
    } catch {
      continue;
    }

    let info;
    try {
      info = await stat(target);
    } catch {
      continue;
    }

    const kind: 'file' | 'dir' | undefined = info.isDirectory()
      ? 'dir'
      : info.isFile()
        ? 'file'
        : undefined;
    if (!kind) continue;

    const relPath = toPosixPath(relative(root, target));
    const mimeType =
      kind === 'file' ? inferMentionMimeType(relPath) : undefined;

    resolved.push({
      path: relPath,
      absolutePath: target,
      kind,
      ...(item.startLine !== undefined ? { startLine: item.startLine } : {}),
      ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
      ...(mimeType ? { mimeType } : {}),
    });
  }

  return resolved;
}

function inferMentionMimeType(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'text/plain';
}
