import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  EngineSessionListOptions,
  EngineSessionSummary,
} from '@morse/core';
import {
  JsonlSummaryCache,
  readJsonlHead,
  readJsonlTail,
} from '../shared/jsonl.js';
import { asObject, asString } from '../shared/json.js';
import { extractBlockText, summarizeText } from '../shared/transcript.js';
import { resolvePiSessionsRoot } from './paths.js';

const piSummaryCache = new JsonlSummaryCache<
  EngineSessionSummary | undefined
>();

/**
 * Lists Pi-family sessions persisted as JSONL files under a sessions root.
 */
export function listPiSessions(
  options?: EngineSessionListOptions,
  env?: NodeJS.ProcessEnv,
  sessionsRootOverride?: string,
): EngineSessionSummary[] {
  const sessionsRoot = sessionsRootOverride ?? resolvePiSessionsRoot(env);
  if (!existsSync(sessionsRoot)) {
    return [];
  }

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const entry of readdirSync(sessionsRoot)) {
    const folder = join(sessionsRoot, entry);
    let files: string[];
    try {
      files = readdirSync(folder);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith('.jsonl')) continue;
      const fullPath = join(folder, file);
      const summary = readPiSessionSummary(fullPath, file);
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

function readPiSessionSummary(
  filePath: string,
  fileName: string,
): EngineSessionSummary | undefined {
  const cached = piSummaryCache.get(filePath);
  if (cached.hit) {
    return cached.value;
  }

  const head = readJsonlHead(filePath);
  if (!head) {
    return undefined;
  }

  let sessionId: string | undefined;
  let cwd = '';
  let title: string | undefined;
  let parentSessionId: string | undefined;
  let updatedAt: string | undefined;

  const inspectLines = (
    lines: readonly string[],
    allowFirstUserTitle: boolean,
  ) => {
    for (const line of lines) {
      if (!line.trim()) continue;
      let record: Record<string, unknown>;
      try {
        record = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }

      const ts = asString(record['timestamp']);
      if (ts) updatedAt = ts;

      const type = record['type'];
      if (type === 'session') {
        sessionId = asString(record['id']) ?? sessionId;
        cwd = asString(record['cwd']) ?? cwd;
        const parent = asString(record['parentSession']);
        if (parent) parentSessionId = parent;
        continue;
      }
      if (type === 'session_info') {
        const name = asString(record['name']);
        if (name) title = name;
        continue;
      }
      if (allowFirstUserTitle && !title && type === 'message') {
        const msg = asObject(record['message']);
        if (msg?.['role'] === 'user') {
          const text = extractBlockText(msg['content']);
          if (text) title = summarizeText(text);
        }
      }
    }
  };

  inspectLines(head.lines, true);
  if (head.truncated) {
    // Check only the bounded tail for any late `session_info` rename or final timestamp.
    inspectLines(readJsonlTail(filePath, head.size), false);
  }

  if (!sessionId) {
    const underscore = fileName.lastIndexOf('_');
    const stem = fileName.slice(0, -'.jsonl'.length);
    sessionId = underscore !== -1 ? stem.slice(underscore + 1) : stem;
  }
  if (!updatedAt) {
    updatedAt = new Date(head.mtimeMs).toISOString();
  }

  const summary: EngineSessionSummary = {
    sessionId,
    cwd,
    ...(title ? { title } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(parentSessionId ? { parentSessionId, origin: 'fork' as const } : {}),
  };
  piSummaryCache.set(filePath, head.mtimeMs, head.size, summary);
  return summary;
}
