import { execFileSync } from 'node:child_process';
import type { OutputChannelLogger } from './logger';

const STRIPPED_HOST_VARS = [
  'ELECTRON_RUN_AS_NODE',
  'VSCODE_HANDLES_UNCAUGHT_ERRORS',
  'VSCODE_IPC_HOOK',
  'VSCODE_NLS_CONFIG',
  'VSCODE_CODE_CACHE_PATH',
] as const;

const WINDOWS_ENV_KEYS = [
  'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  'HKCU\\Environment',
] as const;

let cachedWindowsRegistryEnv: Map<string, string> | undefined;

/**
 * Builds the environment passed to spawned ACP CLI engines (`pi-acp`,
 * `opencode`, `agy`, `omp`, `command-code`, `codex-acp`, `claude-agent-acp`, `copilot`, `hermes`, `openclaw`).
 *
 * VS Code / Electron's Extension Host intentionally strips variables such as
 * `NODE_OPTIONS` (e.g. `--use-system-ca`) from `process.env` and injects
 * `ELECTRON_RUN_AS_NODE=1`. Restoring missing system/user variables ensures
 * CLI engines inherit the user's TLS / CA / proxy configuration cleanly
 * without mutating the shared Extension Host `process.env`.
 */
export function resolveEngineEnv(
  logger?: OutputChannelLogger,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };

  for (const key of STRIPPED_HOST_VARS) {
    delete env[key];
  }

  if (process.platform === 'win32') {
    restoreWindowsRegistryEnv(env, logger);
  }

  return env;
}

function restoreWindowsRegistryEnv(
  env: NodeJS.ProcessEnv,
  logger?: OutputChannelLogger,
): void {
  const registryVars = readWindowsRegistryEnv();
  if (registryVars.size === 0) {
    return;
  }

  const existingKeys = new Set<string>();
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && value.length > 0) {
      existingKeys.add(key.toLowerCase());
    }
  }

  const restored: string[] = [];
  for (const [name, rawValue] of registryVars) {
    const lower = name.toLowerCase();
    if (lower === 'path' || existingKeys.has(lower)) {
      continue;
    }
    const expanded = expandWindowsEnvRefs(rawValue, env);
    if (expanded.length === 0) {
      continue;
    }
    env[name] = expanded;
    existingKeys.add(lower);
    restored.push(name);
  }

  if (restored.length > 0) {
    logger?.info(
      `Restored Windows system env vars for CLI engines: ${restored.join(', ')}`,
    );
  }
}

function readWindowsRegistryEnv(): Map<string, string> {
  if (cachedWindowsRegistryEnv) {
    return cachedWindowsRegistryEnv;
  }

  const merged = new Map<string, string>();
  const keyNames = new Map<string, string>();

  for (const regKey of WINDOWS_ENV_KEYS) {
    const entries = queryRegistryKey(regKey);
    for (const [name, value] of entries) {
      const lower = name.toLowerCase();
      const prevName = keyNames.get(lower);
      if (prevName && prevName !== name) {
        merged.delete(prevName);
      }
      keyNames.set(lower, name);
      merged.set(name, value);
    }
  }

  cachedWindowsRegistryEnv = merged;
  return merged;
}

function queryRegistryKey(regKey: string): Array<[string, string]> {
  try {
    const stdout = execFileSync('reg.exe', ['query', regKey], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 2000,
    });
    return parseRegistryQueryOutput(stdout);
  } catch {
    return [];
  }
}

export function parseRegistryQueryOutput(
  stdout: string,
): Array<[string, string]> {
  const results: Array<[string, string]> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const match = /^\s{4}(.+?)\s{4}(REG_SZ|REG_EXPAND_SZ)\s{4}(.*)$/.exec(
      rawLine,
    );
    if (!match) {
      continue;
    }
    const name = match[1]?.trim();
    const value = match[3] ?? '';
    if (name && value.length > 0) {
      results.push([name, value]);
    }
  }
  return results;
}

export function expandWindowsEnvRefs(
  value: string,
  env: NodeJS.ProcessEnv,
): string {
  if (!value.includes('%')) {
    return value;
  }
  const lookup = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) {
      lookup.set(k.toLowerCase(), v);
    }
  }
  return value.replace(/%([^%]+)%/g, (full, ref: string) => {
    return lookup.get(ref.toLowerCase()) ?? full;
  });
}
