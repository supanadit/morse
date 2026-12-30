import type { EngineModelOption } from '@morse/core';
import { asPositiveNumber, asString } from '../shared/json.js';

interface RawOmpModel {
  provider?: unknown;
  kind?: unknown;
  id?: unknown;
  selector?: unknown;
  name?: unknown;
  contextWindow?: unknown;
  maxTokens?: unknown;
  input?: unknown;
}

/**
 * Parses `omp models --json` output into normalized {@link EngineModelOption}s.
 * Non-chat auxiliary entries (`tiny`, `stt`, `tts`, `search`) are omitted when
 * a `kind` tag is explicitly set to something other than `chat` or `llm`.
 */
export function parseOmpModelsOutput(stdout: string): EngineModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return [];
  }

  const rawList = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>)['models'])
      ? ((parsed as Record<string, unknown>)['models'] as unknown[])
      : [];

  const models: EngineModelOption[] = [];
  const seen = new Set<string>();

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as RawOmpModel;
    const kind = asString(raw.kind)?.toLowerCase();
    if (kind && kind !== 'chat' && kind !== 'llm') {
      continue;
    }

    const provider = asString(raw.provider);
    const id = asString(raw.id);
    const selector = asString(raw.selector);
    const fullId =
      selector ?? (provider && id ? `${provider}/${id}` : id);
    if (!fullId || seen.has(fullId)) continue;
    seen.add(fullId);

    const name = asString(raw.name) ?? id ?? fullId;
    const contextWindow = asPositiveNumber(raw.contextWindow);
    const outputLimit = asPositiveNumber(raw.maxTokens);
    const capabilities = Array.isArray(raw.input)
      ? raw.input.filter((x): x is string => typeof x === 'string')
      : undefined;

    models.push({
      id: fullId,
      name,
      ...(provider ? { provider } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(outputLimit ? { outputLimit } : {}),
      ...(capabilities?.length ? { capabilities } : {}),
    });
  }

  return models;
}
