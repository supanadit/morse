import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { EngineModelOption } from '@morse/core';
import type { EngineModelMetadata } from '../adapter.js';
import { asFiniteNumber, asObject, asString } from '../shared/json.js';
import { resolvePiAgentDir } from './paths.js';

export type PiModelLimitInfo = EngineModelMetadata;

let cachedPiModelsPath = '';
let cachedPiModelsMtime = -1;
let cachedPiLimits = new Map<string, PiModelLimitInfo>();

export function resolvePiModelLimits(
  modelId: string | undefined,
  env?: NodeJS.ProcessEnv,
): PiModelLimitInfo | undefined {
  if (!modelId) return undefined;
  const map = loadPiModelLimitsMap(env);
  const direct = map.get(modelId);
  if (direct) return direct;
  const slash = modelId.indexOf('/');
  if (slash !== -1) {
    return map.get(modelId.slice(slash + 1));
  }
  return undefined;
}

export function listPiConfigModels(
  env?: NodeJS.ProcessEnv,
): EngineModelOption[] {
  const map = loadPiModelLimitsMap(env);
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

function loadPiModelLimitsMap(
  env: NodeJS.ProcessEnv = process.env,
): Map<string, PiModelLimitInfo> {
  const modelsPath = join(resolvePiAgentDir(env), 'models.json');
  if (modelsPath !== cachedPiModelsPath) {
    cachedPiModelsPath = modelsPath;
    cachedPiModelsMtime = -1;
    cachedPiLimits = new Map();
  }
  if (!existsSync(modelsPath)) {
    return cachedPiLimits;
  }
  try {
    const mtime = statSync(modelsPath).mtimeMs;
    if (mtime === cachedPiModelsMtime) {
      return cachedPiLimits;
    }
    const raw = asObject(JSON.parse(readFileSync(modelsPath, 'utf8')));
    const next = new Map<string, PiModelLimitInfo>();
    const providers = asObject(raw?.['providers']);
    if (providers) {
      for (const [providerId, cfg] of Object.entries(providers)) {
        const providerCfg = asObject(cfg);
        const models = providerCfg?.['models'];
        if (!Array.isArray(models)) continue;
        for (const item of models) {
          const m = asObject(item);
          if (!m) continue;
          const id = asString(m['id']);
          const name = asString(m['name']);
          const contextWindow = asFiniteNumber(m['contextWindow']);
          const outputLimit = asFiniteNumber(m['maxTokens']);
          const rawInput = m['input'];
          const capabilities = Array.isArray(rawInput)
            ? rawInput.filter((x): x is string => typeof x === 'string')
            : undefined;
          if (
            id &&
            (contextWindow || outputLimit || capabilities?.length || name)
          ) {
            const info: PiModelLimitInfo = {
              provider: providerId,
              name,
              contextWindow,
              outputLimit,
              capabilities,
            };
            next.set(`${providerId}/${id}`, info);
            if (!next.has(id)) next.set(id, info);
          }
        }
      }
    }
    cachedPiModelsMtime = mtime;
    cachedPiLimits = next;
    return next;
  } catch {
    return cachedPiLimits;
  }
}
