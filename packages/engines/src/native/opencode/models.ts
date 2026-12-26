import type { EngineModelOption } from '@morse/core';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  resolveHomeDir,
  resolveXdgConfigHome,
  type EngineModelMetadata,
} from '../adapter.js';
import { asFiniteNumber as asNumber, asString } from '../shared/json.js';
import { getOpenCodeDb, onOpenCodeDbReset } from './db.js';

export type ModelLimitInfo = EngineModelMetadata;

let cachedOpenCodeConfigKey = '';
let cachedOpenCodeConfigMtime = -1;
let cachedOpenCodeConfigLimits = new Map<string, ModelLimitInfo>();
let cachedCatalogLoaded = false;
let cachedCatalogLimits = new Map<string, ModelLimitInfo>();
let cachedMergedLimits = new Map<string, ModelLimitInfo>();

onOpenCodeDbReset(() => {
  cachedCatalogLoaded = false;
  cachedCatalogLimits = new Map();
  cachedMergedLimits = new Map();
});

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

function loadOpenCodeCatalogLimits(
  env: NodeJS.ProcessEnv = process.env,
): Map<string, ModelLimitInfo> {
  const db = getOpenCodeDb(env);
  if (!db) {
    return cachedCatalogLimits;
  }
  if (cachedCatalogLoaded) {
    return cachedCatalogLimits;
  }
  cachedCatalogLoaded = true;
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
  const prevCatalog = cachedCatalogLimits;
  const catalog = loadOpenCodeCatalogLimits(env);
  let changed = catalog !== prevCatalog || (!hadCatalog && catalog.size > 0);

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
