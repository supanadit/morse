import { parse } from 'smol-toml';
import { configureBus } from './bus.js';
import { CodexEngine } from './engine.js';
import type { MorseLogger, BotEngineAdapter } from '@morse/system';
import { spawn } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
  lstatSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { THINKING_LEVELS } from '@morse/agent';
import {
  UnsupportedByHostError,
  type BotEngineLayout,
  type BotEngineCapabilities,
} from '@morse/system';

export const CODEX_BOT_CAPABILITIES: BotEngineCapabilities = {
  supportsSubagents: false,
  supportsThinkingLevels: true,
  credentials: 'stored',
};

function directory(root: string, name: string) {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (realpathSync(dir) !== join(realpathSync(root), name))
    throw new Error('Unsafe Codex bot directory');
  return dir;
}
function localFile(root: string, dir: string, name: string) {
  const path = join(directory(root, dir), name);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('Invalid Codex bot file');
  return path;
}
function read(path: string) {
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
}
function write(path: string, value: string) {
  writeFileSync(path, value, { mode: 0o600 });
}

export function botCodexEnv(root: string, base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(base).filter(
      ([key]) => !/^(MORSE_|CODEX_|XDG_|NODE_OPTIONS$|LD_PRELOAD$)/i.test(key),
    ),
  );
  return {
    ...env,
    HOME: root,
    USERPROFILE: root,
    CODEX_HOME: directory(root, 'config'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: join(root, 'sessions'),
  };
}

function parseSettings(content: string) {
  try {
    return parse(content);
  } catch {
    // TOML parser diagnostics may include lines containing credentials.
    throw new Error('Invalid Codex config.toml');
  }
}

// Only the two scalar settings owned by the wizard are edited, before the first table.
function settings(root: string) {
  const path = localFile(root, 'config', 'config.toml');
  const content = read(path);
  const data = parseSettings(content);
  const value = (key: string) => (typeof data[key] === 'string' ? data[key] : undefined);
  return { path, content, data, value };
}

// A matching line can be inside a multiline string or another table. Only
// remove it when the parsed top-level key actually disappears.
function removeSetting(content: string, key: string) {
  const assignments = new RegExp(`^[ \t]*(?:${key}|"${key}"|'${key}')[ \t]*=.*$`, 'gm');
  for (const match of content.matchAll(assignments)) {
    const next = content.slice(0, match.index) + content.slice(match.index + match[0].length);
    if (!Object.hasOwn(parseSettings(next), key)) return next;
  }
  throw new Error('Cannot safely edit Codex setting ' + key);
}

export const codexBotLayout: BotEngineLayout = {
  write(root, config) {
    if (
      config.providers.length ||
      config.mcpServers?.length ||
      config.tools !== undefined ||
      config.subagents?.length
    )
      throw new UnsupportedByHostError('Codex bots support built-in models and the Morse bus only');
    const file = settings(root);
    let updated = file.content;
    for (const [key, value] of Object.entries({
      model: config.model === null ? null : config.model?.id,
      model_reasoning_effort: config.thinkingLevel ?? null,
    })) {
      if (value === undefined) continue;
      if (Object.hasOwn(file.data, key)) updated = removeSetting(updated, key);
      if (value !== null && value !== 'off')
        updated = key + ' = ' + JSON.stringify(value) + '\n' + updated;
    }
    parseSettings(updated);
    const key = config.credentials.find((c) => c.provider === 'openai')?.apiKey;
    if (key) write(localFile(root, 'config', 'auth.json'), JSON.stringify({ OPENAI_API_KEY: key }));
    write(localFile(root, 'config', 'AGENTS.md'), config.persona);
    if (config.agentsMd !== undefined)
      write(localFile(root, 'workspace', 'AGENTS.md'), config.agentsMd);
    write(file.path, updated);
  },
  read(root) {
    const file = settings(root);
    const id = file.value('model');
    return {
      persona: read(localFile(root, 'config', 'AGENTS.md')),
      agentsMd: read(localFile(root, 'workspace', 'AGENTS.md')),
      model: id ? { provider: 'codex', name: id, id } : undefined,
      thinkingLevel: THINKING_LEVELS.find(
        (level) => level === file.value('model_reasoning_effort'),
      ),
    };
  },
};

export async function importCodexGlobalConfig(
  root: string,
  home = process.env.CODEX_HOME || join(homedir(), '.codex'),
) {
  const local = settings(root);
  const defaults = parseSettings(read(join(home, 'config.toml')));
  const inherited: string[] = [];
  for (const name of ['model', 'model_reasoning_effort']) {
    const value = defaults[name];
    if (
      !Object.hasOwn(local.data, name) &&
      typeof value === 'string' &&
      /^[a-zA-Z0-9._-]+$/.test(value)
    )
      inherited.push(name + ' = ' + JSON.stringify(value));
  }
  const next = [...inherited, local.content].join('\n');
  if (inherited.length) parseSettings(next);
  const target = localFile(root, 'config', 'auth.json');
  const source = join(home, 'auth.json');
  if (!existsSync(target) && existsSync(source)) {
    const auth = JSON.parse(readFileSync(source, 'utf8'));
    if (!auth?.OPENAI_API_KEY && !auth?.tokens) return false;
    writeFileSync(target, JSON.stringify(auth), { mode: 0o600, flag: 'wx' });
  }
  if (inherited.length) write(local.path, next);
  return existsSync(target) || inherited.length > 0;
}

export function codexBotAdapter(bin: string, logger?: MorseLogger): BotEngineAdapter {
  return {
    kind: 'codex',
    capabilities: CODEX_BOT_CAPABILITIES,
    layout: codexBotLayout,
    inheritEnv: ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL'],
    importGlobalConfig: (root) => importCodexGlobalConfig(root),
    createFactory(root, base) {
      const env = botCodexEnv(root, base);
      if (base.MORSE_BUS_URL) {
        localFile(root, 'config', 'config.toml');
        configureBus(directory(root, 'config'), base.MORSE_BUS_URL);
      }
      const cwd = directory(root, 'workspace');
      const engine = new CodexEngine({
        logger,
        launch: () =>
          spawn(bin, ['app-server', '-c', 'cli_auth_credentials_store="file"'], {
            cwd,
            env,
            windowsHide: true,
          }),
      });
      return {
        ...engine.factory,
        dispose: () => engine.dispose(),
        removeSession: (id) => engine.catalog.remove(id),
      };
    },
  };
}
