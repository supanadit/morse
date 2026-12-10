import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CliEngineDiscovery } from './cli-discovery.js';
import { CliProbe } from './cli-probe.js';

const tempDirs: string[] = [];

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-discovery-'));
  tempDirs.push(dir);
  return dir;
}

async function createExecutable(dir: string, name: string): Promise<string> {
  const filePath = join(dir, name);
  await writeFile(filePath, '#!/bin/sh\nexit 0\n');
  await chmod(filePath, 0o755);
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
      env: { PATH: `${firstDir}:${secondDir}` },
      includeCommonDirs: false,
    });

    expect(await probe.resolve('')).toBeUndefined();
    expect(await probe.resolve('tool')).toBe(firstMatch);
    expect(await probe.resolve('dir-named-cmd')).toBeUndefined();
    expect(await probe.resolve('missing')).toBeUndefined();
  });
});

describe('CliEngineDiscovery', () => {
  it('discovers executable CLIs from PATH and ignores missing or non-executable ones', async () => {
    const binDir = await createTempDir();
    const opencodePath = await createExecutable(binDir, 'opencode');
    const nonExecPath = join(binDir, 'pi-acp');

    await writeFile(nonExecPath, '#!/bin/sh\nexit 0\n');
    await chmod(nonExecPath, 0o644);

    const discovery = new CliEngineDiscovery({
      env: { PATH: binDir },
      includeCommonDirs: false,
    });

    const all = await discovery.discover();
    expect(all.map((e) => [e.descriptor.id, e.available])).toEqual([
      ['opencode', true],
      ['agy', false],
      ['pi', false],
    ]);
    expect(all[0]?.executablePath).toBe(opencodePath);

    const available = await discovery.listAvailable();
    expect(available).toHaveLength(1);
    expect(available[0]?.descriptor.id).toBe('opencode');
  });

  it('supports extraDirs when listing available engines', async () => {
    const extraDir = await createTempDir();
    const agyPath = await createExecutable(extraDir, 'agy');

    const discovery = new CliEngineDiscovery({
      env: { PATH: '' },
      extraDirs: [extraDir],
      includeCommonDirs: false,
    });

    const available = await discovery.listAvailable();
    expect(available.map((e) => e.descriptor.id)).toEqual(['agy']);
    expect(available[0]?.executablePath).toBe(agyPath);
  });

  it('supports explicit absolute command paths', async () => {
    const dir = await createTempDir();
    const customBin = await createExecutable(dir, 'custom-agent');

    const discovery = new CliEngineDiscovery({
      env: { PATH: '' },
      includeCommonDirs: false,
      descriptors: [
        {
          id: 'custom',
          name: 'Custom',
          transport: 'acp',
          command: customBin,
        },
      ],
    });

    const available = await discovery.listAvailable();
    expect(available).toHaveLength(1);
    expect(available[0]?.executablePath).toBe(customBin);
  });

  it('resolves BINARY_PATH_ACP_* env vars and programmatic overrides', async () => {
    const dir = await createTempDir();
    const customPi = await createExecutable(dir, 'custom-pi-acp');
    const customOpenCode = await createExecutable(dir, 'custom-opencode');
    const customAgy = await createExecutable(dir, 'custom-agy');

    const discovery = new CliEngineDiscovery({
      env: {
        PATH: '',
        BINARY_PATH_ACP_PI: customPi,
        BINARY_PATH_ACP_OPENCODE: customOpenCode,
        BINARY_PATH_ACP_ANTIGRAVITY: customAgy,
      },
      includeCommonDirs: false,
    });

    const available = await discovery.listAvailable();
    expect(available.map((e) => [e.descriptor.id, e.executablePath])).toEqual([
      ['opencode', customOpenCode],
      ['agy', customAgy],
      ['pi', customPi],
    ]);
  });

  it('prefers options.overrides over env vars and reports error on invalid override', async () => {
    const binDir = await createTempDir();
    await createExecutable(binDir, 'pi-acp');
    const overridePi = await createExecutable(binDir, 'override-pi-acp');

    const withOverride = await new CliEngineDiscovery({
      env: { PATH: binDir, BINARY_PATH_ACP_PI: '/nonexistent/pi-acp' },
      overrides: { pi: overridePi },
      includeCommonDirs: false,
    }).listAvailable();
    expect(withOverride.find((e) => e.descriptor.id === 'pi')?.executablePath).toBe(
      overridePi,
    );

    const discovery = new CliEngineDiscovery({
      env: { PATH: binDir, BINARY_PATH_ACP_PI: '/nonexistent/pi-acp' },
      includeCommonDirs: false,
    });
    const all = await discovery.discover();
    const piResult = all.find((e) => e.descriptor.id === 'pi');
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

    const available = await new CliEngineDiscovery({ probe }).listAvailable();
    expect(available.map((e) => [e.descriptor.id, e.executablePath])).toEqual([
      ['opencode', opencodePath],
    ]);
  });
});
