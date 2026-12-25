import {
  appendAssistantStepSegment,
  appendAssistantTextSegment,
  type EngineModelOption,
  type EngineSessionHistory,
  type EngineSessionListOptions,
  type EngineSessionSummary,
} from '@morse/core';
import type { SessionMessage, TraceStepStatus } from '@morse/protocol';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  resolveHomeDir,
  resolveXdgConfigHome,
  type EngineModelMetadata,
  type EngineSessionLineage,
} from '../adapter.js';

let cachedDb: DatabaseSync | undefined;

function getOpenCodeDb(): DatabaseSync | undefined {
  if (cachedDb) {
    return cachedDb;
  }
  const dbPath = join(homedir(), '.local', 'share', 'opencode', 'opencode.db');
  if (!existsSync(dbPath)) {
    return undefined;
  }
  cachedDb = new DatabaseSync(dbPath, { readOnly: true });
  return cachedDb;
}

export type OpenCodeSessionLineage = EngineSessionLineage;

export function listOpenCodeSessions(
  options?: EngineSessionListOptions,
): EngineSessionSummary[] | undefined {
  const db = getOpenCodeDb();
  if (!db) {
    return undefined;
  }
  return listOpenCodeSessionsFromDb(db, options);
}

export function listOpenCodeSessionsFromDb(
  db: DatabaseSync,
  options?: EngineSessionListOptions,
): EngineSessionSummary[] | undefined {
  const table = resolveOpenCodeSessionTable(db);
  if (!table) {
    return undefined;
  }

  const columns = new Set(
    (
      db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>
    ).map((c) => c.name),
  );
  if (!columns.has('id')) {
    return undefined;
  }

  const cwdCol = columns.has('directory')
    ? 'directory'
    : columns.has('cwd')
      ? 'cwd'
      : undefined;
  const titleCol = columns.has('title') ? 'title' : undefined;
  const updatedCol = columns.has('time_updated')
    ? 'time_updated'
    : columns.has('updated_at')
      ? 'updated_at'
      : columns.has('time_created')
        ? 'time_created'
        : undefined;
  const parentCol = columns.has('parent_id') ? 'parent_id' : undefined;
  const forkCol = columns.has('fork_session_id')
    ? 'fork_session_id'
    : undefined;
  const archivedCol = columns.has('time_archived')
    ? 'time_archived'
    : undefined;

  const selectCols = [
    'id',
    cwdCol ? `${cwdCol} AS cwd` : `'' AS cwd`,
    titleCol ? `${titleCol} AS title` : `NULL AS title`,
    updatedCol ? `${updatedCol} AS updated` : `NULL AS updated`,
    parentCol ? `${parentCol} AS parent_id` : `NULL AS parent_id`,
    forkCol ? `${forkCol} AS fork_session_id` : `NULL AS fork_session_id`,
  ];

  const whereParts: string[] = [];
  if (archivedCol) {
    whereParts.push(`${archivedCol} IS NULL`);
  }
  const whereClause =
    whereParts.length > 0 ? `WHERE ${whereParts.join(' AND ')}` : '';
  const orderClause = updatedCol ? `ORDER BY ${updatedCol} DESC` : '';

  const rows = db
    .prepare(
      `SELECT ${selectCols.join(', ')} FROM ${table} ${whereClause} ${orderClause}`,
    )
    .all() as Array<{
    id: string;
    cwd: string | null;
    title: string | null;
    updated: number | string | null;
    parent_id: string | null;
    fork_session_id: string | null;
  }>;

  const filterCwd = options?.cwd?.trim();
  const summaries: EngineSessionSummary[] = [];

  for (const row of rows) {
    if (!row.id) continue;
    const cwd = typeof row.cwd === 'string' ? row.cwd : '';
    if (filterCwd && cwd !== filterCwd) continue;
    const updatedAt = toIsoTimestamp(row.updated);
    const title =
      typeof row.title === 'string' && row.title.trim().length > 0
        ? row.title.trim()
        : undefined;

    const summary: EngineSessionSummary = {
      sessionId: row.id,
      cwd,
      ...(title ? { title } : {}),
      ...(updatedAt ? { updatedAt } : {}),
    };

    if (row.parent_id) {
      summary.parentSessionId = row.parent_id;
      summary.subagent = true;
      summary.origin = 'subagent';
    } else if (row.fork_session_id) {
      summary.parentSessionId = row.fork_session_id;
      summary.origin = 'fork';
    }

    summaries.push(summary);
  }

  return summaries;
}

function resolveOpenCodeSessionTable(
  db: DatabaseSync,
): 'session_v2' | 'session' | undefined {
  try {
    const tables = db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session')`,
      )
      .all() as Array<{ name: string }>;
    const names = new Set(tables.map((t) => t.name));
    if (names.has('session_v2')) return 'session_v2';
    if (names.has('session')) return 'session';
  } catch {
    // Ignore schema lookup errors.
  }
  return undefined;
}

function toIsoTimestamp(value: number | string | null | undefined): string | undefined {
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : new Date(parsed).toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString();
  }
  return undefined;
}

export function readOpenCodeSessionLineage(): Map<
  string,
  OpenCodeSessionLineage
> {
  const db = getOpenCodeDb();
  if (!db) {
    return new Map();
  }
  return readOpenCodeSessionLineageFromDb(db);
}

export function readOpenCodeSessionLineageFromDb(
  db: DatabaseSync,
): Map<string, OpenCodeSessionLineage> {
  const result = new Map<string, OpenCodeSessionLineage>();
  try {
    const rows = db
      .prepare(
        `SELECT id, parent_id, fork_session_id
         FROM session_v2
         WHERE (parent_id IS NOT NULL AND parent_id != '')
            OR (fork_session_id IS NOT NULL AND fork_session_id != '')`,
      )
      .all() as Array<{
      id: string;
      parent_id: string | null;
      fork_session_id: string | null;
    }>;

    for (const row of rows) {
      if (row.parent_id) {
        result.set(row.id, {
          parentSessionId: row.parent_id,
          subagent: true,
          origin: 'subagent',
        });
      } else if (row.fork_session_id) {
        result.set(row.id, {
          parentSessionId: row.fork_session_id,
          origin: 'fork',
        });
      }
    }
  } catch {
    // Older OpenCode schemas may not have session_v2.
  }
  return result;
}

export function readOpenCodeSessionHistory(
  sessionId: string,
): EngineSessionHistory | undefined {
  const db = getOpenCodeDb();
  if (!db) {
    return undefined;
  }
  return readOpenCodeSessionHistoryFromDb(db, sessionId);
}

export function readOpenCodeSessionHistoryFromDb(
  db: DatabaseSync,
  sessionId: string,
): EngineSessionHistory | undefined {

  const rows = db
    .prepare(
      `SELECT id, type, time_created, data
       FROM session_message
       WHERE session_id = ? AND type IN ('user', 'assistant', 'model-switched', 'compaction')
       ORDER BY seq ASC`,
    )
    .all(sessionId) as Array<{
    id: string;
    type: string;
    time_created: number;
    data: string;
  }>;

  if (rows.length === 0) {
    return undefined;
  }

  const partRows = db
    .prepare(
      `SELECT message_id, type, call_id, data
       FROM session_part
       WHERE session_id = ?
       ORDER BY time_created ASC, ordinal ASC`,
    )
    .all(sessionId) as Array<{
    message_id: string;
    type: string;
    call_id: string | null;
    data: string;
  }>;

  const partsByMsg = new Map<string, typeof partRows>();
  for (const part of partRows) {
    const bucket = partsByMsg.get(part.message_id);
    if (bucket) bucket.push(part);
    else partsByMsg.set(part.message_id, [part]);
  }

  const messages: SessionMessage[] = [];
  let currentAssistant: SessionMessage | undefined;
  let currentModelId: string | undefined;
  let currentModeId: string | undefined;
  let currentThinkingLevel: string | undefined;
  let totalInput = 0;
  let totalOutput = 0;
  let totalReasoning = 0;
  let totalCacheRead = 0;
  let totalCacheWrite = 0;
  let totalCost = 0;
  let lastContextTokens: number | undefined;
  let hasUsage = false;
  let speedTokens = 0;
  let speedSeconds = 0;
  const speedRates: number[] = [];

  for (const row of rows) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(row.data) as Record<string, unknown>;
    } catch {
      continue;
    }

    const createdAt = new Date(row.time_created || Date.now()).toISOString();

    if (row.type === 'model-switched') {
      const model = data['model'] as Record<string, unknown> | undefined;
      if (model) {
        const provider = asString(model['providerID']);
        const id = asString(model['id']);
        if (id) currentModelId = provider ? `${provider}/${id}` : id;
      }
      continue;
    }

    if (row.type === 'compaction') {
      const summary = asString(data['summary']);
      if (data['status'] === 'completed' && summary && summary.length > 0) {
        const tokens = data['tokens'] as Record<string, unknown> | undefined;
        const tokensBefore = asNumber(tokens?.['input']);
        currentAssistant = undefined;
        messages.push({
          id: row.id,
          role: 'compaction',
          text: summary,
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          createdAt,
        });
      }
      continue;
    }

    if (row.type === 'user') {
      const text = asString(data['text']) ?? extractText(data['content']);
      if (text) {
        currentAssistant = undefined;
        messages.push({ id: row.id, role: 'user', text, createdAt });
      }
      continue;
    }

    if (row.type === 'assistant') {
      const tokens = data['tokens'] as Record<string, unknown> | undefined;
      if (tokens && typeof tokens === 'object') {
        const inp = asNumber(tokens['input']);
        const out = asNumber(tokens['output']);
        const reas = asNumber(tokens['reasoning']);
        const cache = tokens['cache'] as Record<string, unknown> | undefined;
        const cr = asNumber(cache?.['read']);
        const cw = asNumber(cache?.['write']);
        if (inp !== undefined) {
          totalInput += inp;
          hasUsage = true;
        }
        if (out !== undefined) {
          totalOutput += out;
          hasUsage = true;
        }
        if (reas !== undefined) {
          totalReasoning += reas;
          hasUsage = true;
        }
        if (cr !== undefined) {
          totalCacheRead += cr;
          hasUsage = true;
        }
        if (cw !== undefined) {
          totalCacheWrite += cw;
          hasUsage = true;
        }
        const ctx = (inp ?? 0) + (cr ?? 0) + (cw ?? 0);
        if (ctx > 0) {
          lastContextTokens = ctx;
          hasUsage = true;
        }
      }
      const rowCost = asNumber(data['cost']);
      if (rowCost !== undefined) {
        totalCost += rowCost;
        hasUsage = true;
      }

      const time = data['time'] as Record<string, unknown> | undefined;
      const outTokens = asNumber(tokens?.['output']) ?? 0;
      const tCreated = asNumber(time?.['created']);
      const tCompleted = asNumber(time?.['completed']);
      if (
        outTokens >= 25 &&
        tCreated !== undefined &&
        tCompleted !== undefined &&
        tCompleted > tCreated
      ) {
        const secs = (tCompleted - tCreated) / 1000;
        speedTokens += outTokens;
        speedSeconds += secs;
        speedRates.push(outTokens / secs);
      }

      const agent = asString(data['agent']);
      if (agent) currentModeId = agent;
      const model = data['model'] as Record<string, unknown> | undefined;
      if (model) {
        const provider = asString(model['providerID']);
        const id = asString(model['id']);
        const variant = asString(model['variant']);
        if (id) currentModelId = provider ? `${provider}/${id}` : id;
        if (variant) currentThinkingLevel = variant;
      }

      if (!currentAssistant) {
        currentAssistant = {
          id: row.id,
          role: 'assistant',
          text: '',
          ...(currentModelId ? { model: currentModelId } : {}),
          ...(currentThinkingLevel
            ? { thinkingLevel: currentThinkingLevel }
            : {}),
          createdAt,
        };
        messages.push(currentAssistant);
      } else {
        if (currentModelId && !currentAssistant.model) {
          currentAssistant.model = currentModelId;
        }
        if (currentThinkingLevel && !currentAssistant.thinkingLevel) {
          currentAssistant.thinkingLevel = currentThinkingLevel;
        }
      }

      const content = data['content'];
      if (Array.isArray(content)) {
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          const bType = b['type'];
          if (bType === 'text' && typeof b['text'] === 'string') {
            appendAssistantTextSegment(currentAssistant, b['text'], {
              separateParagraphs: true,
            });
          } else if (bType === 'reasoning' || bType === 'thinking') {
            const thought = asString(b['text']) ?? asString(b['thinking']);
            if (thought) {
              const timing = extractToolTiming(b, undefined);
              currentAssistant.thinking =
                (currentAssistant.thinking ? `${currentAssistant.thinking}\n` : '') +
                thought;
              appendAssistantStepSegment(currentAssistant, {
                id: `${row.id}-thought-${currentAssistant.steps?.length ?? 0}`,
                kind: 'thought',
                title: 'Thinking',
                preview: summarize(thought),
                content: thought,
                ...(timing.startedAt !== undefined
                  ? { startedAt: timing.startedAt }
                  : {}),
                ...(timing.durationMs !== undefined
                  ? { durationMs: timing.durationMs }
                  : {}),
                status: 'completed',
              });
            }
          } else if (bType === 'tool' || bType === 'tool-call') {
            const toolName =
              asString(b['tool']) ?? asString(b['name']) ?? 'Tool';
            const state = b['state'] as Record<string, unknown> | undefined;
            const status = mapStatus(asString(state?.['status'] ?? b['status']));
            const rawInput = state?.['input'] ?? b['input'];
            const preview = summarizeInput(rawInput);
            const input = formatToolInput(rawInput);
            const output = extractToolOutput(state);
            const timing = extractToolTiming(b, state);
            appendAssistantStepSegment(currentAssistant, {
              id:
                asString(b['callID']) ??
                asString(b['id']) ??
                `${row.id}-tool-${currentAssistant.steps?.length ?? 0}`,
              kind: 'tool',
              title: formatToolTitle(toolName),
              ...(preview ? { preview } : {}),
              ...(input ? { input } : {}),
              ...(output ? { output } : {}),
              ...(timing.startedAt !== undefined
                ? { startedAt: timing.startedAt }
                : {}),
              ...(timing.durationMs !== undefined
                ? { durationMs: timing.durationMs }
                : {}),
              status,
            });
          }
        }
      }

      let lastStepContextTokens: number | undefined;
      for (const part of partsByMsg.get(row.id) ?? []) {
        let pData: Record<string, unknown>;
        try {
          pData = JSON.parse(part.data) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (part.type === 'text' && typeof pData['text'] === 'string') {
          appendAssistantTextSegment(currentAssistant, pData['text'], {
            separateParagraphs: true,
          });
        } else if (
          (part.type === 'reasoning' || part.type === 'thinking') &&
          typeof pData['text'] === 'string'
        ) {
          const timing = extractToolTiming(pData, undefined);
          appendAssistantStepSegment(currentAssistant, {
            id: `${row.id}-part-thought-${currentAssistant.steps?.length ?? 0}`,
            kind: 'thought',
            title: 'Thinking',
            preview: summarize(pData['text']),
            content: pData['text'],
            ...(timing.startedAt !== undefined
              ? { startedAt: timing.startedAt }
              : {}),
            ...(timing.durationMs !== undefined
              ? { durationMs: timing.durationMs }
              : {}),
            status: 'completed',
          });
        } else if (part.type === 'tool') {
          const toolName = asString(pData['tool']) ?? 'Tool';
          const state = pData['state'] as Record<string, unknown> | undefined;
          const status = mapStatus(asString(state?.['status']));
          const rawInput = state?.['input'];
          const preview = summarizeInput(rawInput);
          const input = formatToolInput(rawInput);
          const output = extractToolOutput(state);
          const timing = extractToolTiming(pData, state);
          appendAssistantStepSegment(currentAssistant, {
            id:
              part.call_id ??
              `${row.id}-part-tool-${currentAssistant.steps?.length ?? 0}`,
            kind: 'tool',
            title: formatToolTitle(toolName),
            ...(preview ? { preview } : {}),
            ...(input ? { input } : {}),
            ...(output ? { output } : {}),
            ...(timing.startedAt !== undefined
              ? { startedAt: timing.startedAt }
              : {}),
            ...(timing.durationMs !== undefined
              ? { durationMs: timing.durationMs }
              : {}),
            status,
          });
        } else if (part.type === 'step-finish') {
          const stepTokens = pData['tokens'] as
            | Record<string, unknown>
            | undefined;
          if (stepTokens && typeof stepTokens === 'object') {
            const sInp = asNumber(stepTokens['input']) ?? 0;
            const sCache = stepTokens['cache'] as
              | Record<string, unknown>
              | undefined;
            const sCr = asNumber(sCache?.['read']) ?? 0;
            const sCw = asNumber(sCache?.['write']) ?? 0;
            const sCtx = sInp + sCr + sCw;
            if (sCtx > 0) {
              lastStepContextTokens = sCtx;
            }
          }
        }
      }
      if (lastStepContextTokens !== undefined) {
        lastContextTokens = lastStepContextTokens;
        hasUsage = true;
      }
    }
  }

  const limits = resolveOpenCodeModelLimits(currentModelId);
  const speed =
    speedRates.length > 0 && speedSeconds > 0
      ? {
          avgTokensPerSecond: speedTokens / speedSeconds,
          peakTokensPerSecond: Math.max(...speedRates),
          slowestTokensPerSecond: Math.min(...speedRates),
          lastTokensPerSecond: speedRates[speedRates.length - 1],
        }
      : undefined;

  let streaming = false;
  try {
    const statusRow = db
      .prepare(
        `SELECT time_busy, time_idle, time_compacting
         FROM session_v2
         WHERE id = ?`,
      )
      .get(sessionId) as
      | {
          time_busy: number | null;
          time_idle: number | null;
          time_compacting: number | null;
        }
      | undefined;
    if (statusRow) {
      const busy = statusRow.time_busy ?? 0;
      const idle = statusRow.time_idle ?? 0;
      const compacting = statusRow.time_compacting ?? 0;
      if ((busy > 0 && busy > idle) || (compacting > 0 && compacting > idle)) {
        streaming = true;
      }
    }
  } catch {
    // Older/in-memory DBs may not have session_v2
  }
  if (!streaming) {
    const lastMsg = messages[messages.length - 1];
    if (
      lastMsg?.role === 'assistant' &&
      lastMsg.steps?.some((s) => s.status === 'running')
    ) {
      streaming = true;
    }
  }

  return {
    messages,
    currentModelId,
    currentModeId,
    currentThinkingLevel,
    ...(streaming ? { streaming: true } : {}),
    ...(hasUsage || limits || speed
      ? {
          usage: {
            contextTokens: lastContextTokens,
            contextWindow: limits?.contextWindow,
            outputLimit: limits?.outputLimit,
            inputTokens: totalInput || undefined,
            outputTokens: totalOutput || undefined,
            reasoningTokens: totalReasoning || undefined,
            cacheReadTokens: totalCacheRead || undefined,
            cacheWriteTokens: totalCacheWrite || undefined,
            cost: totalCost || undefined,
            ...(speed ? { speed } : {}),
          },
        }
      : {}),
  };
}

export type ModelLimitInfo = EngineModelMetadata;

let cachedOpenCodeConfigKey = '';
let cachedOpenCodeConfigMtime = -1;
let cachedOpenCodeConfigLimits = new Map<string, ModelLimitInfo>();
let cachedCatalogLoaded = false;
let cachedCatalogLimits = new Map<string, ModelLimitInfo>();
let cachedMergedLimits = new Map<string, ModelLimitInfo>();

export function resolveOpenCodeModelLimits(
  modelId: string | undefined,
  env?: NodeJS.ProcessEnv,
): ModelLimitInfo | undefined {
  if (!modelId) return undefined;
  const map = loadOpenCodeModelLimitsMap(env);
  const direct = map.get(modelId);
  if (direct) return direct;
  const slash = modelId.indexOf('/');
  if (slash !== -1) {
    return map.get(modelId.slice(slash + 1));
  }
  return undefined;
}

export function listOpenCodeConfigModels(
  env?: NodeJS.ProcessEnv,
): EngineModelOption[] {
  const map = loadOpenCodeModelLimitsMap(env);
  const seen = new Set<string>();
  const models: EngineModelOption[] = [];
  for (const [key, info] of map.entries()) {
    if (!key.includes('/') || seen.has(key)) continue;
    seen.add(key);
    models.push({
      id: key,
      name: info.name ?? key,
      ...(info.provider ? { provider: info.provider } : {}),
      ...(info.contextWindow ? { contextWindow: info.contextWindow } : {}),
      ...(info.outputLimit ? { outputLimit: info.outputLimit } : {}),
      ...(info.capabilities?.length ? { capabilities: info.capabilities } : {}),
    });
  }
  return models;
}

function normalizeCapabilities(rawInput: unknown): string[] | undefined {
  if (!Array.isArray(rawInput)) return undefined;
  const out = new Set<string>();
  for (const item of rawInput) {
    if (typeof item !== 'string') continue;
    const lower = item.toLowerCase();
    if (lower === 'text') out.add('text');
    else if (lower === 'image' || lower.startsWith('image/')) out.add('image');
    else if (lower === 'audio' || lower.startsWith('audio/')) out.add('audio');
    else if (lower === 'video' || lower.startsWith('video/')) out.add('video');
    else if (lower === 'pdf' || lower === 'application/pdf') out.add('pdf');
  }
  return out.size > 0 ? [...out] : undefined;
}

function collectProviderModels(
  providers: unknown,
  target: Map<string, ModelLimitInfo>,
): void {
  if (!providers || typeof providers !== 'object') return;
  for (const [providerId, cfg] of Object.entries(
    providers as Record<string, unknown>,
  )) {
    if (!cfg || typeof cfg !== 'object') continue;
    const models = (cfg as Record<string, unknown>)['models'];
    if (!models || typeof models !== 'object') continue;
    for (const [id, modelCfg] of Object.entries(
      models as Record<string, unknown>,
    )) {
      if (!modelCfg || typeof modelCfg !== 'object') continue;
      const m = modelCfg as Record<string, unknown>;
      const limit = m['limit'] as Record<string, unknown> | undefined;
      const modalities = m['modalities'] as Record<string, unknown> | undefined;
      const capabilities = normalizeCapabilities(modalities?.['input']);
      const name = asString(m['name']);
      const contextWindow = asNumber(limit?.['context']);
      const outputLimit = asNumber(limit?.['output']);
      if (contextWindow || outputLimit || capabilities?.length || name) {
        const info: ModelLimitInfo = {
          provider: providerId,
          name,
          contextWindow,
          outputLimit,
          capabilities,
        };
        target.set(`${providerId}/${id}`, info);
        if (!target.has(id)) target.set(id, info);
      }
    }
  }
}

function loadOpenCodeCatalogLimits(): Map<string, ModelLimitInfo> {
  if (cachedCatalogLoaded) {
    return cachedCatalogLimits;
  }
  cachedCatalogLoaded = true;
  const db = getOpenCodeDb();
  if (!db) {
    return cachedCatalogLimits;
  }
  try {
    const row = db
      .prepare(`SELECT value FROM kv WHERE key = 'models-dev:v2:catalog'`)
      .get() as { value?: string } | undefined;
    if (!row?.value) {
      return cachedCatalogLimits;
    }
    const parsed = JSON.parse(row.value) as Record<string, unknown>;
    const body =
      typeof parsed['body'] === 'string'
        ? (JSON.parse(parsed['body']) as unknown)
        : parsed['body'];
    const next = new Map<string, ModelLimitInfo>();
    collectProviderModels(body, next);
    cachedCatalogLimits = next;
  } catch {
    // Ignore catalog read/parse errors
  }
  return cachedCatalogLimits;
}

function findOpenCodeConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  const dirs = [
    join(resolveXdgConfigHome(env), 'opencode'),
    join(resolveHomeDir(env), '.opencode'),
  ];
  for (const dir of dirs) {
    const jsoncPath = join(dir, 'opencode.jsonc');
    if (existsSync(jsoncPath)) return jsoncPath;
    const jsonPath = join(dir, 'opencode.json');
    if (existsSync(jsonPath)) return jsonPath;
  }
  return undefined;
}

function loadOpenCodeModelLimitsMap(
  env: NodeJS.ProcessEnv = process.env,
): Map<string, ModelLimitInfo> {
  const hadCatalog = cachedCatalogLoaded;
  const catalog = loadOpenCodeCatalogLimits();
  let changed = !hadCatalog && catalog.size > 0;

  const configPath = findOpenCodeConfigPath(env);
  const configKey = configPath ?? '';
  if (configKey !== cachedOpenCodeConfigKey) {
    cachedOpenCodeConfigKey = configKey;
    cachedOpenCodeConfigMtime = -1;
    cachedOpenCodeConfigLimits = new Map();
    changed = true;
  }
  if (configPath) {
    try {
      const mtime = statSync(configPath).mtimeMs;
      if (mtime !== cachedOpenCodeConfigMtime) {
        const raw = parseJsonc(readFileSync(configPath, 'utf8')) as Record<
          string,
          unknown
        >;
        const next = new Map<string, ModelLimitInfo>();
        collectProviderModels(raw['provider'], next);
        cachedOpenCodeConfigMtime = mtime;
        cachedOpenCodeConfigLimits = next;
        changed = true;
      }
    } catch {
      // Keep previous config limits on transient read/parse errors
    }
  }

  if (changed || cachedMergedLimits.size === 0) {
    const merged = new Map<string, ModelLimitInfo>(catalog);
    for (const [key, value] of cachedOpenCodeConfigLimits.entries()) {
      merged.set(key, value);
    }
    cachedMergedLimits = merged;
  }
  return cachedMergedLimits;
}

function parseJsonc(input: string): unknown {
  let out = '';
  let inString = false;
  let escaped = false;
  const len = input.length;

  for (let i = 0; i < len; i++) {
    const ch = input[i]!;
    const next = i + 1 < len ? input[i + 1] : '';

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && input[i] !== '\n') i++;
      if (i < len) out += '\n';
      continue;
    }

    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i += 1;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < len && /\s/.test(input[j]!)) j++;
      if (input[j] === '}' || input[j] === ']') {
        continue;
      }
    }

    out += ch;
  }

  return JSON.parse(out);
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

function formatToolInput(input: unknown): string | undefined {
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

function extractToolOutput(
  state: Record<string, unknown> | undefined,
): string | undefined {
  if (!state) return undefined;
  let output = asString(state['output']);
  if (!output && state['content'] !== undefined) {
    const extracted = extractText(state['content']);
    if (extracted) {
      output = extracted;
    }
  }
  if (!output) {
    const err = state['error'];
    if (typeof err === 'string' && err.trim()) {
      output = err.trim();
    } else if (err && typeof err === 'object') {
      try {
        const json = JSON.stringify(err, null, 2);
        if (json && json !== '{}') {
          output = json;
        }
      } catch {
        // ignore
      }
    }
  }
  const metadata = state['metadata'] as Record<string, unknown> | undefined;
  const exit = metadata ? asNumber(metadata['exit']) : undefined;
  if (exit !== undefined && exit !== 0) {
    if (!output) {
      return `Command exited with code ${exit}`;
    }
    if (!output.includes('exited with code')) {
      return `${output}\n\nCommand exited with code ${exit}`;
    }
  }
  return output;
}

function extractToolTiming(
  block: Record<string, unknown>,
  state: Record<string, unknown> | undefined,
): { startedAt?: number; durationMs?: number } {
  const time = (block['time'] ?? state?.['time']) as
    | Record<string, unknown>
    | undefined;
  if (!time || typeof time !== 'object') {
    return {};
  }
  const startedAt =
    asNumber(time['ran']) ?? asNumber(time['created']) ?? asNumber(time['start']);
  const completedAt = asNumber(time['completed']) ?? asNumber(time['end']);
  const durationMs =
    startedAt !== undefined &&
    completedAt !== undefined &&
    completedAt >= startedAt
      ? completedAt - startedAt
      : undefined;
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
  };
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

function mapStatus(raw: string | undefined): TraceStepStatus {
  if (!raw) return 'completed';
  const lower = raw.toLowerCase();
  if (lower === 'error' || lower === 'failed' || lower === 'cancelled') {
    return 'failed';
  }
  if (lower === 'running' || lower === 'pending' || lower === 'in_progress') {
    return 'running';
  }
  return 'completed';
}

function summarize(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 140);
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}
