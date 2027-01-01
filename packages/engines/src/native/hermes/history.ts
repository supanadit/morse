import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineSessionHistory,
  formatToolTitle,
} from '@morse/core';
import type {
  PromptAttachment,
  SessionMessage,
  SessionTraceStep,
  SessionUsage,
} from '@morse/protocol';
import { resolveHomeDir } from '../adapter.js';
import { resolveHermesTranscriptTarget } from './compaction.js';
import {
  getHermesColumnNames,
  getHermesDb,
  getHermesTableNames,
} from './db.js';
import { resolveHermesHome } from './paths.js';
import {
  asArray,
  asFiniteNumber,
  asObject,
  asString,
} from '../shared/json.js';
import {
  extractBlockText,
  formatToolInput,
  summarizeText,
  summarizeToolInput,
} from '../shared/transcript.js';

const HERMES_WAKE_DISPLAY_KINDS = new Set([
  'process_complete',
  'async_delegation_complete',
  'internal_notification',
]);

const HERMES_STEER_PREFIX_RE =
  /^\[(?:User steering(?: message)?|Steer)[^\]]*\]\s*/i;

const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const HERMES_IMAGE_REF_LINE_RE = /^@image:(.+)$/;
const HERMES_SCREENSHOT_LINE_RE = /^\[screenshot\]$/;
const HERMES_IMAGE_MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
};

interface RawHermesMessageRow {
  id: number;
  role: string | null;
  content: string | null;
  tool_call_id: string | null;
  tool_calls: string | null;
  tool_name: string | null;
  reasoning_content: string | null;
  reasoning: string | null;
  timestamp: number | string | null;
  display_kind: string | null;
  display_metadata: string | null;
  _compressed_summary: number | null;
}

/**
 * Reads a Hermes session transcript and async liveness snapshot from
 * `~/.hermes/state.db` without booting `hermes acp`.
 */
export function readHermesSessionHistory(
  sessionId: string,
  env: NodeJS.ProcessEnv = process.env,
): EngineSessionHistory | undefined {
  const db = getHermesDb(env);
  if (!db) {
    return undefined;
  }
  try {
    return readHermesSessionHistoryFromDb(db, sessionId, resolveHermesHome(env));
  } catch {
    return undefined;
  }
}

export function readHermesSessionHistoryFromDb(
  db: DatabaseSync,
  sessionId: string,
  _hermesHome?: string,
): EngineSessionHistory | undefined {
  const trimmed = sessionId.trim();
  if (!trimmed) {
    return undefined;
  }

  const tables = readTableNames(db);
  if (!tables.has('messages')) {
    return undefined;
  }

  const target = tables.has('sessions')
    ? resolveHermesTranscriptTarget(db, trimmed)
    : trimmed;

  const msgColumns = readColumnNames(db, 'messages');
  if (!msgColumns.has('session_id') || !msgColumns.has('role')) {
    return undefined;
  }

  const selectCol = (name: string): string =>
    msgColumns.has(name) ? name : `NULL AS ${name}`;

  const whereActive = msgColumns.has('active')
    ? ' AND COALESCE(active, 1) = 1'
    : '';
  const orderCol = msgColumns.has('id') ? 'id ASC' : 'rowid ASC';

  const rows = db
    .prepare(
      `SELECT ${msgColumns.has('id') ? 'id' : 'rowid AS id'},
              role,
              ${selectCol('content')},
              ${selectCol('tool_call_id')},
              ${selectCol('tool_calls')},
              ${selectCol('tool_name')},
              ${selectCol('reasoning_content')},
              ${selectCol('reasoning')},
              ${selectCol('timestamp')},
              ${selectCol('display_kind')},
              ${selectCol('display_metadata')},
              ${selectCol('_compressed_summary')}
       FROM messages
       WHERE session_id = ?${whereActive}
       ORDER BY ${orderCol}`,
    )
    .all(target) as unknown as RawHermesMessageRow[];

  const sessionMeta = tables.has('sessions')
    ? readHermesSessionMeta(db, target, trimmed)
    : {};
  const liveness = readHermesLiveness(db, tables, trimmed, target);

  if (rows.length === 0) {
    if (!liveness.streaming) {
      return undefined;
    }
    return {
      messages: [],
      ...(sessionMeta.currentModelId
        ? { currentModelId: sessionMeta.currentModelId }
        : {}),
      ...(sessionMeta.usage ? { usage: sessionMeta.usage } : {}),
      streaming: true,
    };
  }

  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  const toolStepById = new Map<string, SessionTraceStep>();
  let thoughtCount = 0;

  const ensureAssistant = (createdAt: string, id: string): SessionMessage => {
    if (currentAssistant) {
      return currentAssistant;
    }
    const created: SessionMessage = {
      id,
      role: 'assistant',
      text: '',
      ...(sessionMeta.currentModelId
        ? { model: sessionMeta.currentModelId }
        : {}),
      createdAt,
    };
    currentAssistant = created;
    messages.push(created);
    return created;
  };

  for (const row of rows) {
    const role = (row.role ?? '').trim().toLowerCase();
    const displayKind = (row.display_kind ?? '').trim().toLowerCase();
    const createdAt = toHermesIsoTimestamp(row.timestamp);
    const msgId = `hermes-msg-${row.id}`;
    const metadata = parseJsonObject(row.display_metadata);

    if (displayKind === 'hidden') {
      continue;
    }

    if (row._compressed_summary === 1) {
      const summaryText = extractHermesText(row.content);
      if (summaryText) {
        currentAssistant = undefined;
        messages.push({
          id: msgId,
          role: 'assistant',
          text: summaryText,
          createdAt,
        });
      }
      continue;
    }

    if (displayKind === 'failed_turn') {
      const notice =
        extractDisplayText(metadata) ??
        extractHermesText(row.content) ??
        'Turn failed';
      currentAssistant = undefined;
      messages.push({
        id: msgId,
        role: 'system',
        systemKind: 'error',
        text: notice,
        createdAt,
      });
      continue;
    }

    if (HERMES_WAKE_DISPLAY_KINDS.has(displayKind)) {
      const notice =
        extractDisplayText(metadata) ??
        summarizeWakeContent(extractHermesText(row.content));
      if (notice) {
        currentAssistant = undefined;
        messages.push({
          id: msgId,
          role: 'system',
          systemKind: 'wake',
          text: notice,
          createdAt,
        });
      }
      continue;
    }

    if (role === 'user') {
      const rawText = extractHermesText(row.content);
      if (displayKind === 'steer') {
        const steered = unwrapHermesSteerText(rawText, metadata);
        const parsed = parseHermesUserContent(steered, msgId);
        if (parsed.text || parsed.attachments.length > 0) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'user',
            text: parsed.text,
            ...(parsed.attachments.length > 0
              ? { attachments: parsed.attachments }
              : {}),
            createdAt,
          });
        }
        continue;
      }

      if (rawText && rawText.trimStart().startsWith('[System:')) {
        const notice =
          extractDisplayText(metadata) ?? summarizeWakeContent(rawText);
        if (notice) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'system',
            systemKind: 'wake',
            text: notice,
            createdAt,
          });
        }
        continue;
      }

      if (rawText) {
        const parsed = parseHermesUserContent(rawText, msgId);
        if (parsed.text || parsed.attachments.length > 0) {
          currentAssistant = undefined;
          messages.push({
            id: msgId,
            role: 'user',
            text: parsed.text,
            ...(parsed.attachments.length > 0
              ? { attachments: parsed.attachments }
              : {}),
            createdAt,
          });
        }
      }
      continue;
    }

    if (role === 'assistant') {
      const thought =
        asString(row.reasoning_content)?.trim() ||
        asString(row.reasoning)?.trim() ||
        '';
      const parsedCalls = parseHermesToolCalls(row.tool_calls);
      const text = extractHermesText(row.content);

      if (!thought && parsedCalls.length === 0 && !text) {
        continue;
      }

      const assistant = ensureAssistant(createdAt, msgId);

      if (thought) {
        assistant.thinking = assistant.thinking
          ? `${assistant.thinking}\n\n${thought}`
          : thought;
        thoughtCount += 1;
        appendAssistantStepSegment(assistant, {
          id: `${assistant.id}-thought-${thoughtCount}`,
          kind: 'thought',
          title: 'Thinking',
          content: thought,
          preview: summarizeText(thought),
          status: 'completed',
        });
      }

      for (let i = 0; i < parsedCalls.length; i += 1) {
        const call = parsedCalls[i]!;
        const toolId =
          call.id ?? `${assistant.id}-tool-${assistant.steps?.length ?? 0}`;
        const input = formatToolInput(call.args);
        const preview = summarizeToolInput(call.args);
        const step: SessionTraceStep = {
          id: toolId,
          kind: 'tool',
          title: formatToolTitle(call.name),
          ...(preview ? { preview } : {}),
          ...(input ? { input } : {}),
          status: 'running',
        };
        toolStepById.set(toolId, step);
        appendAssistantStepSegment(assistant, step);
      }

      if (text) {
        appendAssistantTextSegment(assistant, text, {
          separateParagraphs: true,
        });
      }
      continue;
    }

    if (role === 'tool') {
      const callId = asString(row.tool_call_id)?.trim();
      const output = extractHermesText(row.content);

      if (stepOrExists(toolStepById, callId)) {
        const step = toolStepById.get(callId!)!;
        if (output) {
          step.output = output;
        }
        const failed = isHermesToolError(output, metadata);
        step.status = failed ? 'failed' : 'completed';
      }
      continue;
    }
  }

  const hasUnmatchedRunningTool = messages.some(
    (m) =>
      m.role === 'assistant' &&
      m.steps?.some((s) => s.kind === 'tool' && s.status === 'running'),
  );
  const streaming = liveness.streaming;

  if (!streaming && hasUnmatchedRunningTool) {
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

  if (messages.length === 0 && !streaming) {
    return undefined;
  }

  return {
    messages,
    ...(sessionMeta.currentModelId
      ? { currentModelId: sessionMeta.currentModelId }
      : {}),
    ...(sessionMeta.usage ? { usage: sessionMeta.usage } : {}),
    ...(streaming ? { streaming: true } : {}),
  };
}

function readHermesSessionMeta(
  db: DatabaseSync,
  targetId: string,
  rootId: string,
): { currentModelId?: string; usage?: Partial<SessionUsage> } {
  const cols = readColumnNames(db, 'sessions');
  if (!cols.has('id')) {
    return {};
  }
  const col = (name: string): string =>
    cols.has(name) ? name : `NULL AS ${name}`;
  const row = db
    .prepare(
      `SELECT ${col('model')},
              ${col('provider')},
              ${col('model_config')},
              ${col('input_tokens')},
              ${col('output_tokens')},
              ${col('cache_read_tokens')},
              ${col('cache_write_tokens')},
              ${col('reasoning_tokens')},
              ${col('last_prompt_tokens')},
              ${col('context_tokens')},
              ${col('estimated_cost_usd')},
              ${col('cost_usd')},
              ${col('cost')}
       FROM sessions
       WHERE id = ?
       LIMIT 1`,
    )
    .get(targetId) as Record<string, unknown> | undefined;

  const fallbackRow =
    !row && rootId !== targetId
      ? (db
          .prepare(
            `SELECT ${col('model')}, ${col('provider')}, ${col('model_config')}
             FROM sessions WHERE id = ? LIMIT 1`,
          )
          .get(rootId) as Record<string, unknown> | undefined)
      : undefined;

  const source = row ?? fallbackRow;
  if (!source) {
    return {};
  }

  const modelConfig = parseJsonObject(asString(source['model_config']));
  const rawModel =
    asString(source['model'])?.trim() ??
    asString(modelConfig?.['model'])?.trim();
  const rawProvider =
    asString(source['provider'])?.trim() ??
    asString(modelConfig?.['provider'])?.trim();
  const currentModelId = formatHermesModelId(rawProvider, rawModel);

  const usage: Partial<SessionUsage> = {};
  const inputTokens = asFiniteNumber(source['input_tokens']);
  const outputTokens = asFiniteNumber(source['output_tokens']);
  const cacheReadTokens = asFiniteNumber(source['cache_read_tokens']);
  const cacheWriteTokens = asFiniteNumber(source['cache_write_tokens']);
  const reasoningTokens = asFiniteNumber(source['reasoning_tokens']);
  const contextTokens =
    asFiniteNumber(source['last_prompt_tokens']) ??
    asFiniteNumber(source['context_tokens']);
  const cost =
    asFiniteNumber(source['estimated_cost_usd']) ??
    asFiniteNumber(source['cost_usd']) ??
    asFiniteNumber(source['cost']);

  if (inputTokens !== undefined && inputTokens > 0) {
    usage.inputTokens = inputTokens;
  }
  if (outputTokens !== undefined && outputTokens > 0) {
    usage.outputTokens = outputTokens;
  }
  if (cacheReadTokens !== undefined && cacheReadTokens > 0) {
    usage.cacheReadTokens = cacheReadTokens;
  }
  if (cacheWriteTokens !== undefined && cacheWriteTokens > 0) {
    usage.cacheWriteTokens = cacheWriteTokens;
  }
  if (reasoningTokens !== undefined && reasoningTokens > 0) {
    usage.reasoningTokens = reasoningTokens;
  }
  if (contextTokens !== undefined && contextTokens > 0) {
    usage.contextTokens = contextTokens;
  }
  if (cost !== undefined && cost > 0) {
    usage.cost = cost;
  }

  return {
    ...(currentModelId ? { currentModelId } : {}),
    ...(Object.keys(usage).length > 0 ? { usage } : {}),
  };
}

function readHermesLiveness(
  db: DatabaseSync,
  tables: ReadonlySet<string>,
  rootId: string,
  targetId: string,
): { streaming: boolean } {
  const sessionIds = rootId === targetId ? [rootId] : [rootId, targetId];
  const placeholders = sessionIds.map(() => '?').join(', ');
  let streaming = false;

  if (tables.has('session_admissions')) {
    try {
      const cols = readColumnNames(db, 'session_admissions');
      if (cols.has('session_id') && cols.has('status')) {
        const row = db
          .prepare(
            `SELECT COUNT(*) AS cnt
             FROM session_admissions
             WHERE session_id IN (${placeholders})
               AND LOWER(status) IN ('started', 'unknown', 'running')`,
          )
          .get(...sessionIds) as { cnt?: number } | undefined;
        if ((row?.cnt ?? 0) > 0) {
          streaming = true;
        }
      }
    } catch {
      // Ignore schema mismatch in older Hermes databases.
    }
  }

  return { streaming };
}

function stepOrExists(
  map: ReadonlyMap<string, SessionTraceStep>,
  callId: string | undefined,
): boolean {
  return Boolean(callId && map.has(callId));
}

function readTableNames(db: DatabaseSync): Set<string> {
  return getHermesTableNames(db);
}

function readColumnNames(db: DatabaseSync, table: string): Set<string> {
  return getHermesColumnNames(db, table);
}

function formatHermesModelId(
  provider?: string,
  model?: string,
): string | undefined {
  if (!model) {
    return undefined;
  }
  if (model.includes(':') || model.includes('/')) {
    return model;
  }
  return provider ? `${provider}:${model}` : model;
}

function parseJsonObject(
  raw: string | null | undefined,
): Record<string, unknown> | undefined {
  if (!raw || !raw.trim()) {
    return undefined;
  }
  try {
    return asObject(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function extractDisplayText(
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  if (!metadata) {
    return undefined;
  }
  const direct =
    asString(metadata['display_text'])?.trim() ??
    asString(metadata['title'])?.trim() ??
    asString(metadata['summary'])?.trim();
  return direct || undefined;
}

function extractHermesText(raw: string | null | undefined): string {
  if (!raw) {
    return '';
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      const extracted = extractBlockText(parsed);
      if (extracted) {
        return extracted;
      }
    } catch {
      // Treat as plain text.
    }
  }
  return trimmed;
}

function unwrapHermesSteerText(
  raw: string,
  metadata: Record<string, unknown> | undefined,
): string {
  const fromMeta = extractDisplayText(metadata);
  if (fromMeta) {
    return fromMeta;
  }
  return raw.replace(HERMES_STEER_PREFIX_RE, '').trim();
}

function parseHermesUserContent(
  rawText: string,
  messageId: string,
): { text: string; attachments: PromptAttachment[] } {
  if (!rawText.includes('@image:')) {
    return { text: rawText, attachments: [] };
  }
  const attachments: PromptAttachment[] = [];
  const keptLines: string[] = [];
  let lifted = false;
  for (const line of rawText.split(/\r?\n/)) {
    const match = HERMES_IMAGE_REF_LINE_RE.exec(line.trim());
    if (!match) {
      keptLines.push(line);
      continue;
    }
    lifted = true;
    const refPath = resolveHermesImageRefPath(match[1]!);
    if (refPath) {
      attachments.push(
        buildHermesImageAttachment(
          refPath,
          `${messageId}-image-${attachments.length}`,
        ),
      );
    }
  }
  if (!lifted) {
    return { text: rawText, attachments: [] };
  }
  const text = keptLines
    .filter((line) => !HERMES_SCREENSHOT_LINE_RE.test(line.trim()))
    .join('\n')
    .trim();
  return { text, attachments };
}

function resolveHermesImageRefPath(raw: string): string {
  const trimmed = raw.trim();
  let value = trimmed;
  if (trimmed.length >= 2) {
    const head = trimmed[0];
    const tail = trimmed[trimmed.length - 1];
    if (
      (head === '"' && tail === '"') ||
      (head === "'" && tail === "'") ||
      (head === '`' && tail === '`')
    ) {
      value = trimmed.slice(1, -1);
    }
  }
  if (value === trimmed) {
    value = value.replace(/[,.;!?]+$/, '');
  }
  if (value.startsWith('file://')) {
    value = value.slice('file://'.length);
  }
  if (value.startsWith('~/')) {
    return join(resolveHomeDir(), value.slice(2));
  }
  return value;
}

function buildHermesImageAttachment(
  filePath: string,
  id: string,
): PromptAttachment {
  const mimeType =
    HERMES_IMAGE_MIME_BY_EXT[extname(filePath).toLowerCase()] ?? 'image/png';
  let size = 0;
  let dataUrl: string | undefined;
  if (existsSync(filePath)) {
    try {
      const stats = statSync(filePath);
      size = stats.size;
      if (
        mimeType.startsWith('image/') &&
        size > 0 &&
        size <= MAX_INLINE_IMAGE_BYTES
      ) {
        const buffer = readFileSync(filePath);
        dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
      }
    } catch {
      // Best-effort local image hydration.
    }
  }
  return {
    id,
    name: basename(filePath) || 'image',
    mimeType,
    size,
    ...(dataUrl ? { dataUrl } : {}),
  };
}

function summarizeWakeContent(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    return '';
  }
  const firstLine = trimmed.split('\n').find((line) => line.trim().length > 0);
  if (!firstLine) {
    return '';
  }
  return firstLine.length > 180 ? `${firstLine.slice(0, 177)}...` : firstLine;
}

function parseHermesToolCalls(
  raw: string | null | undefined,
): Array<{ id?: string; name: string; args?: unknown }> {
  if (!raw || !raw.trim()) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const items = asArray(parsed);
  if (!items) {
    return [];
  }
  const result: Array<{ id?: string; name: string; args?: unknown }> = [];
  for (const item of items) {
    const rec = asObject(item);
    if (!rec) continue;
    const fn = asObject(rec['function']);
    const id =
      asString(rec['id'])?.trim() ?? asString(rec['call_id'])?.trim();
    const name =
      asString(fn?.['name'])?.trim() ??
      asString(rec['name'])?.trim() ??
      'Tool';
    const rawArgs =
      fn?.['arguments'] ?? rec['arguments'] ?? rec['input'] ?? rec['args'];
    let args: unknown = rawArgs;
    if (typeof rawArgs === 'string' && rawArgs.trim()) {
      try {
        args = JSON.parse(rawArgs);
      } catch {
        args = rawArgs;
      }
    }
    result.push({
      ...(id ? { id } : {}),
      name,
      ...(args !== undefined ? { args } : {}),
    });
  }
  return result;
}

function isHermesToolError(
  output: string,
  metadata: Record<string, unknown> | undefined,
): boolean {
  if (metadata?.['is_error'] === true || metadata?.['error'] === true) {
    return true;
  }
  if (!output) {
    return false;
  }
  const parsed = parseJsonObject(output);
  if (parsed) {
    if (parsed['error'] && parsed['ok'] !== true) {
      return true;
    }
    const exitCode = asFiniteNumber(parsed['exit_code']);
    if (exitCode !== undefined && exitCode !== 0) {
      return true;
    }
  }
  return false;
}

function toHermesIsoTimestamp(value: number | string | null | undefined): string {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    if (!Number.isNaN(d.getTime())) {
      return d.toISOString();
    }
  }
  if (typeof value === 'string' && value.trim()) {
    const num = Number(value);
    if (Number.isFinite(num) && num > 0) {
      const ms = num < 1e12 ? num * 1000 : num;
      const d = new Date(ms);
      if (!Number.isNaN(d.getTime())) {
        return d.toISOString();
      }
    }
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) {
      return new Date(parsed).toISOString();
    }
  }
  return new Date(0).toISOString();
}
