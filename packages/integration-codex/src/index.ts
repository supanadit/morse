import type { MorseLogger } from '@morse/system';
import { CodexEngine } from './engine.js';
import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, isAbsolute, join, resolve } from 'node:path';

export const CODEX_INSTALL_COMMAND = 'npm install -g @openai/codex';

export type CodexSpawnResolution =
  | {
      readonly found: true;
      readonly binaryPath: string;
      readonly source: 'config' | 'env' | 'path';
    }
  | { readonly found: false; readonly reason: string };

export function resolveCodexSpawn(setting?: string, env = process.env): CodexSpawnResolution {
  const configured = setting?.trim();
  const explicit = configured || env.MORSE_CODEX_PATH?.trim();
  const source = configured ? 'config' : explicit ? 'env' : 'path';
  const binary = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const candidates = explicit
    ? [resolve(explicit)]
    : (env.PATH ?? '')
        .split(delimiter)
        .filter((dir) => isAbsolute(dir))
        .map((dir) => join(dir, binary));
  for (const binaryPath of candidates) {
    try {
      if (!statSync(binaryPath).isFile()) continue;
      accessSync(binaryPath, constants.X_OK);
      return { found: true, binaryPath, source };
    } catch {
      // Unusable PATH entries are common.
    }
  }
  return { found: false, reason: 'Codex executable unavailable. Check MORSE_CODEX_PATH or PATH.' };
}
export { CodexEngine };

export function codexCandidates(
  path?: string,
  preferred?: string,
  env = process.env,
  logger?: MorseLogger,
) {
  const resolution = resolveCodexSpawn(path, env);
  if (!resolution.found) return [];
  const engine = new CodexEngine({ bin: resolution.binaryPath, env, logger });
  return [
    {
      kind: engine.kind,
      label: 'Codex',
      engine,
      catalog: engine.catalog,
      extras: undefined,
      available: true,
      preferred: preferred === engine.kind,
    },
  ];
}

export {
  codexBotAdapter,
  codexBotLayout,
  botCodexEnv,
  CODEX_BOT_CAPABILITIES,
  importCodexGlobalConfig,
} from './bot.js';
