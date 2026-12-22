import { symlinkSync, mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { it, expect } from 'vitest';
import { botCodexEnv, codexBotLayout, importCodexGlobalConfig } from './bot.js';

it('pins config and workspace, preserves bot choices and never exposes credentials in inspect', async () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-codex-'));
  const global = join(root, 'global');
  mkdirSync(global);
  writeFileSync(join(global, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'synthetic-global' }));
  const env = botCodexEnv(root, { CODEX_HOME: global, HOME: global, MORSE_AUTH_SECRET: 'hidden' });
  expect(env.CODEX_HOME).toBe(join(root, 'config'));
  expect(env.HOME).toBe(root);
  expect(env.MORSE_AUTH_SECRET).toBeUndefined();
  const config = {
    name: 'A',
    username: 'a',
    description: '',
    persona: 'answer briefly',
    agentsMd: 'use tests',
    providers: [],
    credentials: [{ provider: 'openai', apiKey: 'synthetic-bot' }],
    model: { id: 'example', name: 'example', provider: 'codex' },
  };
  codexBotLayout.write(root, config);
  expect(await importCodexGlobalConfig(root, global)).toBe(true);
  expect(readFileSync(join(root, 'config/auth.json'), 'utf8')).toContain('synthetic-bot');
  expect(codexBotLayout.read(root)).toMatchObject({
    persona: config.persona,
    model: config.model,
    agentsMd: 'use tests',
  });
  expect(JSON.stringify(codexBotLayout.read(root))).not.toContain('synthetic');
  expect(readFileSync(join(global, 'auth.json'), 'utf8')).toContain('synthetic-global');
});

it.skipIf(process.platform === 'win32')('refuses a dangling config link outside the bot', () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-codex-'));
  mkdirSync(join(root, 'config'));
  symlinkSync(join(root, 'outside'), join(root, 'config', 'config.toml'));
  expect(() => codexBotLayout.read(root)).toThrow('Invalid Codex bot file');
});

it('clears effort on a complete edit without resetting the model, credentials or MCP table', () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-reset-'));
  const base = {
    name: 'Bot',
    username: 'bot',
    description: '',
    persona: '',
    providers: [],
    credentials: [],
  };
  codexBotLayout.write(root, {
    ...base,
    credentials: [{ provider: 'openai', apiKey: 'test-key' }],
    model: { id: 'test', name: 'test', provider: 'codex' },
    thinkingLevel: 'high',
  });
  const file = join(root, 'config/config.toml');
  const table = '[mcp_servers.example]\ncommand = "example"\n';
  writeFileSync(file, readFileSync(file, 'utf8') + table);
  codexBotLayout.write(root, base);
  const saved = codexBotLayout.read(root);
  expect(saved.thinkingLevel).toBeUndefined();
  expect(saved.model?.id).toBe('test');
  expect(readFileSync(join(root, 'config/auth.json'), 'utf8')).toContain('test-key');
  expect(readFileSync(file, 'utf8')).toContain(table);
});

it('imports defaults once and respects TOML literal strings, comments and nested keys', async () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-import-'));
  mkdirSync(join(root, 'config'));
  const file = join(root, 'config/config.toml');
  const local = "model = 'local' # keep\n[profiles.work]\nmodel_reasoning_effort = 'low'\n";
  writeFileSync(file, local);
  writeFileSync(join(root, 'config.toml'), 'model = "global"\nmodel_reasoning_effort = "high"\n');
  await importCodexGlobalConfig(root, root);
  const first = readFileSync(file, 'utf8');
  expect(first).toBe('model_reasoning_effort = "high"\n' + local);
  expect(codexBotLayout.read(root).model?.id).toBe('local');
  await importCodexGlobalConfig(root, root);
  expect(readFileSync(file, 'utf8')).toBe(first);
});

it('leaves invalid local settings untouched during import', async () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-invalid-'));
  mkdirSync(join(root, 'config'));
  const file = join(root, 'config/config.toml');
  writeFileSync(file, '[broken');
  writeFileSync(join(root, 'config.toml'), 'model = "global"\n');
  await expect(importCodexGlobalConfig(root, root)).rejects.toThrow();
  expect(readFileSync(file, 'utf8')).toBe('[broken');
});

it('keeps key-like text inside multiline strings when clearing the root effort', () => {
  const root = mkdtempSync(join(tmpdir(), 'morse-multiline-'));
  mkdirSync(join(root, 'config'));
  const file = join(root, 'config/config.toml');
  const prompt = 'instructions = """\nmodel_reasoning_effort = "example"\n"""\n';
  writeFileSync(file, prompt + 'model_reasoning_effort = "high"\n');
  codexBotLayout.write(root, {
    name: 'Bot',
    username: 'bot',
    description: '',
    persona: '',
    providers: [],
    credentials: [],
  });
  expect(readFileSync(file, 'utf8').trim()).toBe(prompt.trim());
});
