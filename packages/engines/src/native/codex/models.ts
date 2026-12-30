import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { resolveHomeDir } from '../adapter.js';

export interface CodexConfigSummary {
  model?: string;
  modelProvider?: string;
  reasoningEffort?: string;
}

export function resolveCodexHome(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const custom = env['CODEX_HOME']?.trim();
  return custom || join(resolveHomeDir(env), '.codex');
}

/**
 * Extracts top-level `model`, `model_provider`, and `model_reasoning_effort`
 * settings from a Codex `config.toml` file.
 */
export function parseCodexConfigToml(raw: string): CodexConfigSummary {
  const result: CodexConfigSummary = {};
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    // Stop scanning top-level keys once a TOML [table] header begins.
    if (line.startsWith('[')) {
      break;
    }
    const match = /^([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(line);
    if (!match) continue;
    const [, key, value] = match;
    if (!value) continue;
    if (key === 'model') result.model = value;
    else if (key === 'model_provider') result.modelProvider = value;
    else if (key === 'model_reasoning_effort') result.reasoningEffort = value;
  }
  return result;
}

export function readCodexConfig(
  env: NodeJS.ProcessEnv = process.env,
): CodexConfigSummary {
  const configPath = join(resolveCodexHome(env), 'config.toml');
  if (!existsSync(configPath)) {
    return {};
  }
  try {
    return parseCodexConfigToml(readFileSync(configPath, 'utf8'));
  } catch {
    return {};
  }
}
