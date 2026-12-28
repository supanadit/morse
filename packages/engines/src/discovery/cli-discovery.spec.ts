import {
  Engine,
  type EngineCapabilities,
  type EngineEvent,
  type EngineSession,
  type EngineSessionListOptions,
  type EngineSessionOptions,
  type EngineSessionSummary,
} from '@morse/core';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createDefaultEngines,
  EngineAntigravity,
  EngineClaude,
  EngineCodex,
  EngineCommandCode,
  EngineCopilot,
  EngineHermes,
  EngineOmp,
  EngineOpenClaw,
  EngineOpenCode,
  EnginePi,
} from '../index.js';
import {
  CliEngineDiscovery,
  CliEngineDiscoveryBatch,
  DEFAULT_CLI_ENGINES,
} from './cli-discovery.js';
import { CliProbe } from './cli-probe.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-discovery-'));
  tempDirs.push(dir);
  return dir;
}

async function createExecutable(dir: string, name: string): Promise<string> {
  const fileName =
    process.platform === 'win32' && !/\.(cmd|bat|exe)$/i.test(name)
      ? `${name}.CMD`
      : name;
  const filePath = join(dir, fileName);
  const content =
    process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n';
  await writeFile(filePath, content);
  if (process.platform !== 'win32') {
    await chmod(filePath, 0o755);
  }
  return filePath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('CliProbe', () => {
  it('resolves executables by PATH order and ignores directories or empty commands', async () => {
    const firstDir = await createTempDir();
    const secondDir = await createTempDir();

    const firstMatch = await createExecutable(firstDir, 'tool');
    await createExecutable(secondDir, 'tool');
    await mkdir(join(firstDir, 'dir-named-cmd'));

    const probe = new CliProbe({
      env: { PATH: `${firstDir}${delimiter}${secondDir}` },
      includeCommonDirs: false,
    });

    expect(await probe.resolve('')).toBeUndefined();
    expect(await probe.resolve('tool')).toBe(firstMatch);
    expect(await probe.resolve('dir-named-cmd')).toBeUndefined();
    expect(await probe.resolve('missing')).toBeUndefined();
  });
});

describe('CliEngineDiscovery', () => {
  it('resolves a single Engine instance', async () => {
    const binDir = await createTempDir();
    const opencodePath = await createExecutable(binDir, 'opencode');

    const discovery = new CliEngineDiscovery(new EngineOpenCode(), {
      env: { PATH: binDir },
      includeCommonDirs: false,
    });

    const result = await discovery.resolve();
    expect(result.engine).toBeInstanceOf(EngineOpenCode);
    expect(result.available).toBe(true);
    expect(result.executablePath).toBe(opencodePath);
  });

  it('supports explicit absolute command paths on custom Engine subclasses', async () => {
    const dir = await createTempDir();
    const customBin = await createExecutable(dir, 'custom-agent');

    class CustomEngine extends Engine {
      readonly id = 'custom';
      readonly name = 'Custom';
      readonly transport = 'acp';
      readonly command = customBin;
      readonly capabilities: EngineCapabilities = {
        streaming: true,
        modes: false,
        models: false,
        resume: false,
        messageEdit: false,
        messageFork: false,
      };
      async start(): Promise<void> {}
      async stop(): Promise<void> {}
      async createSession(_o: EngineSessionOptions): Promise<EngineSession> {
        throw new Error('not implemented');
      }
      async loadSession(_id: string, _cwd: string): Promise<EngineSession> {
        throw new Error('not implemented');
      }
      async listSessions(
        _o?: EngineSessionListOptions,
      ): Promise<EngineSessionSummary[]> {
        return [];
      }
      onEvent(_h: (e: EngineEvent) => void): () => void {
        return () => {};
      }
    }

    const result = await new CliEngineDiscovery(new CustomEngine(), {
      env: { PATH: '' },
      includeCommonDirs: false,
    }).resolve();

    expect(result.available).toBe(true);
    expect(result.executablePath).toBe(customBin);
  });

  it('resolves executables from Engine knownDirectories', async () => {
    const homeDir = await createTempDir();
    const opencodeDir = join(homeDir, '.opencode', 'bin');
    const piDir = join(homeDir, '.pi', 'agent', 'bin');
    await mkdir(opencodeDir, { recursive: true });
    await mkdir(piDir, { recursive: true });

    const opencodePath = await createExecutable(opencodeDir, 'opencode');
    const piPath = await createExecutable(piDir, 'pi-acp');

    const available = await new CliEngineDiscoveryBatch({
      env: { PATH: '', HOME: homeDir, USERPROFILE: homeDir },
    }).availables();

    expect(available.map((e) => [e.engine.id, e.executablePath])).toEqual([
      ['opencode', opencodePath],
      ['pi', piPath],
    ]);
  });
});

describe('CliEngineDiscoveryBatch', () => {
  it('discovers executable CLIs from PATH and ignores missing or non-executable ones', async () => {
    const binDir = await createTempDir();
    const opencodePath = await createExecutable(binDir, 'opencode');
    const nonExecPath = join(binDir, 'pi-acp');

    await writeFile(nonExecPath, '#!/bin/sh\nexit 0\n');
    await chmod(nonExecPath, 0o644);

    const discovery = new CliEngineDiscoveryBatch({
      env: { PATH: binDir },
      includeCommonDirs: false,
    });

    const all = await discovery.resolve();
    expect(all.map((e) => [e.engine.id, e.available])).toEqual([
      ['opencode', true],
      ['agy', false],
      ['pi', false],
      ['omp', false],
      ['command-code', false],
      ['codex', false],
      ['claude', false],
      ['copilot', false],
      ['hermes', false],
      ['openclaw', false],
    ]);
    expect(all[0]?.executablePath).toBe(opencodePath);

    expect(discovery.known().map((e) => e.id)).toEqual([
      'opencode',
      'agy',
      'pi',
      'omp',
      'command-code',
      'codex',
      'claude',
      'copilot',
      'hermes',
      'openclaw',
    ]);

    const available = await discovery.availables();
    expect(available).toHaveLength(1);
    expect(available[0]?.engine.id).toBe('opencode');

    const missing = await discovery.missing();
    expect(missing.map((e) => e.engine.id)).toEqual([
      'agy',
      'pi',
      'omp',
      'command-code',
      'codex',
      'claude',
      'copilot',
      'hermes',
      'openclaw',
    ]);
  });

  it('supports extraDirs when listing available engines', async () => {
    const extraDir = await createTempDir();
    const agyPath = await createExecutable(extraDir, 'agy');

    const discovery = new CliEngineDiscoveryBatch({
      env: { PATH: '' },
      extraDirs: [extraDir],
      includeCommonDirs: false,
    });

    const available = await discovery.availables();
    expect(available.map((e) => e.engine.id)).toEqual(['agy']);
    expect(available[0]?.executablePath).toBe(agyPath);
  });

  it('resolves BINARY_PATH_ACP_* env vars and programmatic overrides', async () => {
    const dir = await createTempDir();
    const customPi = await createExecutable(dir, 'custom-pi-acp');
    const customOpenCode = await createExecutable(dir, 'custom-opencode');
    const customAgy = await createExecutable(dir, 'custom-agy');
    const customOmp = await createExecutable(dir, 'custom-omp');
    const customCommandCode = await createExecutable(dir, 'custom-command-code');
    const customCodex = await createExecutable(dir, 'custom-codex-acp');
    const customClaude = await createExecutable(dir, 'custom-claude-agent-acp');
    const customCopilot = await createExecutable(dir, 'custom-copilot');
    const customHermes = await createExecutable(dir, 'custom-hermes');
    const customOpenClaw = await createExecutable(dir, 'custom-openclaw');

    const discovery = new CliEngineDiscoveryBatch({
      env: {
        PATH: '',
        BINARY_PATH_ACP_PI: customPi,
        BINARY_PATH_ACP_OPENCODE: customOpenCode,
        BINARY_PATH_ACP_ANTIGRAVITY: customAgy,
        BINARY_PATH_ACP_OMP: customOmp,
        BINARY_PATH_ACP_COMMAND_CODE: customCommandCode,
        BINARY_PATH_ACP_CODEX: customCodex,
        BINARY_PATH_ACP_CLAUDE: customClaude,
        BINARY_PATH_ACP_COPILOT: customCopilot,
        BINARY_PATH_ACP_HERMES: customHermes,
        BINARY_PATH_ACP_OPENCLAW: customOpenClaw,
      },
      includeCommonDirs: false,
    });

    const available = await discovery.availables();
    expect(available.map((e) => [e.engine.id, e.executablePath])).toEqual([
      ['opencode', customOpenCode],
      ['agy', customAgy],
      ['pi', customPi],
      ['omp', customOmp],
      ['command-code', customCommandCode],
      ['codex', customCodex],
      ['claude', customClaude],
      ['copilot', customCopilot],
      ['hermes', customHermes],
      ['openclaw', customOpenClaw],
    ]);
  });

  it('prefers options.overrides over env vars and reports error on invalid override', async () => {
    const binDir = await createTempDir();
    await createExecutable(binDir, 'pi-acp');
    const overridePi = await createExecutable(binDir, 'override-pi-acp');

    const withOverride = await new CliEngineDiscoveryBatch({
      env: { PATH: binDir, BINARY_PATH_ACP_PI: '/nonexistent/pi-acp' },
      overrides: { pi: overridePi },
      includeCommonDirs: false,
    }).availables();
    expect(withOverride.find((e) => e.engine.id === 'pi')?.executablePath).toBe(
      overridePi,
    );

    const discovery = new CliEngineDiscoveryBatch({
      env: { PATH: binDir, BINARY_PATH_ACP_PI: '/nonexistent/pi-acp' },
      includeCommonDirs: false,
    });
    const all = await discovery.resolve();
    const piResult = all.find((e) => e.engine.id === 'pi');
    expect(piResult?.available).toBe(false);
    expect(piResult?.error).toContain('/nonexistent/pi-acp');
  });

  it('accepts an injected CliProbe instance', async () => {
    const binDir = await createTempDir();
    const opencodePath = await createExecutable(binDir, 'opencode');
    const probe = new CliProbe({
      env: { PATH: binDir },
      includeCommonDirs: false,
    });

    const available = await new CliEngineDiscoveryBatch({
      probe,
    }).availables();
    expect(available.map((e) => [e.engine.id, e.executablePath])).toEqual([
      ['opencode', opencodePath],
    ]);
  });

  it('uses Engine subclasses for default engines and registry', () => {
    expect(DEFAULT_CLI_ENGINES).toHaveLength(10);
    for (const engine of DEFAULT_CLI_ENGINES) {
      expect(engine).toBeInstanceOf(Engine);
    }
    expect(DEFAULT_CLI_ENGINES.map((e) => e.id)).toEqual([
      'opencode',
      'agy',
      'pi',
      'omp',
      'command-code',
      'codex',
      'claude',
      'copilot',
      'hermes',
      'openclaw',
    ]);

    const registry = createDefaultEngines();
    const opencode = registry.create('opencode');
    const agy = registry.create('agy');
    const pi = registry.create('pi');
    const omp = registry.create('omp');
    const commandCode = registry.create('command-code');
    const codex = registry.create('codex');
    const claude = registry.create('claude');
    const copilot = registry.create('copilot');
    const hermes = registry.create('hermes');
    const openclaw = registry.create('openclaw');

    expect(opencode).toBeInstanceOf(EngineOpenCode);
    expect(agy).toBeInstanceOf(EngineAntigravity);
    expect(pi).toBeInstanceOf(EnginePi);
    expect(omp).toBeInstanceOf(EngineOmp);
    expect(commandCode).toBeInstanceOf(EngineCommandCode);
    expect(codex).toBeInstanceOf(EngineCodex);
    expect(claude).toBeInstanceOf(EngineClaude);
    expect(copilot).toBeInstanceOf(EngineCopilot);
    expect(hermes).toBeInstanceOf(EngineHermes);
    expect(openclaw).toBeInstanceOf(EngineOpenClaw);

    expect(omp.command).toBe('omp');
    expect(omp.args).toEqual(['acp']);
    expect(codex.command).toBe('codex-acp');
    expect(codex.args).toBeUndefined();
    expect(claude.command).toBe('claude-agent-acp');
    expect(claude.args).toBeUndefined();
    expect(copilot.command).toBe('copilot');
    expect(copilot.args).toEqual(['--acp']);
    expect(hermes.command).toBe('hermes');
    expect(hermes.args).toEqual(['acp']);
    expect(openclaw.command).toBe('openclaw');
    expect(openclaw.args).toEqual(['acp']);

    expect(opencode.capabilities.messageFork).toBe(true);
    expect(opencode.capabilities.messageEdit).toBe(true);
    expect(agy.capabilities.messageFork).toBe(true);
    expect(agy.capabilities.messageEdit).toBe(false);
    expect(pi.capabilities.messageFork).toBe(true);
    expect(pi.capabilities.messageEdit).toBe(false);
    expect(omp.capabilities.messageFork).toBe(true);
    expect(omp.capabilities.messageEdit).toBe(false);
    expect(omp.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(commandCode.capabilities.messageFork).toBe(false);
    expect(commandCode.capabilities.messageEdit).toBe(false);
    expect(commandCode.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(codex.capabilities.modes).toBe(true);
    expect(codex.capabilities.models).toBe(true);
    expect(codex.capabilities.messageFork).toBe(true);
    expect(codex.capabilities.messageEdit).toBe(false);
    expect(codex.capabilities.tui).toBe(true);
    expect(codex.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(codex.getTuiActions?.().map((a) => [a.id, a.command])).toEqual([
      ['interactive', 'codex'],
      ['login', 'codex'],
      ['mcp', 'codex'],
    ]);
    expect(claude.capabilities.modes).toBe(true);
    expect(claude.capabilities.models).toBe(true);
    expect(claude.capabilities.messageFork).toBe(true);
    expect(claude.capabilities.messageEdit).toBe(false);
    expect(claude.capabilities.tui).toBe(true);
    expect(claude.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(claude.getTuiActions?.().map((a) => [a.id, a.command])).toEqual([
      ['interactive', 'claude'],
      ['mcp', 'claude'],
      ['login', 'claude'],
    ]);
    expect(copilot.capabilities.modes).toBe(true);
    expect(copilot.capabilities.models).toBe(true);
    expect(copilot.capabilities.resume).toBe(true);
    expect(copilot.capabilities.messageFork).toBe(false);
    expect(copilot.capabilities.messageEdit).toBe(false);
    expect(copilot.capabilities.tui).toBe(true);
    expect(copilot.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(copilot.getTuiActions?.().map((a) => [a.id, a.command])).toEqual([
      ['interactive', 'copilot'],
      ['login', 'copilot'],
      ['mcp', 'copilot'],
    ]);
    expect(hermes.capabilities.modes).toBe(true);
    expect(hermes.capabilities.models).toBe(true);
    expect(hermes.capabilities.resume).toBe(true);
    expect(hermes.capabilities.messageFork).toBe(false);
    expect(hermes.capabilities.messageEdit).toBe(false);
    expect(hermes.capabilities.tui).toBe(true);
    expect(hermes.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(hermes.getTuiActions?.().map((a) => [a.id, a.command])).toEqual([
      ['interactive', 'hermes'],
      ['auth', 'hermes'],
      ['model', 'hermes'],
      ['mcp', 'hermes'],
    ]);
    expect(openclaw.capabilities.modes).toBe(false);
    expect(openclaw.capabilities.models).toBe(true);
    expect(openclaw.capabilities.resume).toBe(true);
    expect(openclaw.capabilities.messageFork).toBe(false);
    expect(openclaw.capabilities.messageEdit).toBe(false);
    expect(openclaw.capabilities.tui).toBe(true);
    expect(openclaw.capabilities.promptMedia).toEqual({
      image: true,
      audio: false,
      video: false,
    });
    expect(openclaw.getTuiActions?.().map((a) => [a.id, a.command])).toEqual([
      ['interactive', 'openclaw'],
      ['onboard', 'openclaw'],
      ['auth', 'openclaw'],
      ['mcp', 'openclaw'],
    ]);
  });
});
