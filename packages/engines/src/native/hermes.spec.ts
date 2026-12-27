import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { HermesNative, resolveHermesHome } from './hermes.js';

describe('HermesNative', () => {
  it('resolves HERMES_HOME override and defaults to ~/.hermes', () => {
    expect(resolveHermesHome({ HOME: '/home/dev' })).toBe(
      join('/home/dev', '.hermes'),
    );
    expect(
      resolveHermesHome({
        HOME: '/home/dev',
        HERMES_HOME: '/custom/hermes',
      }),
    ).toBe('/custom/hermes');
    expect(
      resolveHermesHome({
        HOME: '/home/dev',
        HERMES_HOME: '   ',
      }),
    ).toBe(join('/home/dev', '.hermes'));
  });

  it('exposes config and data directories under HERMES_HOME', () => {
    const native = new HermesNative();
    expect(native.engineId).toBe('hermes');
    expect(
      native.resolveConfigDirs({ HERMES_HOME: '/custom/hermes' }),
    ).toEqual({
      configDirs: ['/custom/hermes'],
      dataDirs: ['/custom/hermes'],
    });
  });

  it('returns interactive, auth, model, and mcp TUI actions', () => {
    const native = new HermesNative();
    const actions = native.getTuiActions({
      command: '/usr/local/bin/hermes',
      env: {},
    });
    expect(actions.map((a) => [a.id, a.command, a.args])).toEqual([
      ['interactive', '/usr/local/bin/hermes', undefined],
      ['auth', '/usr/local/bin/hermes', ['auth']],
      ['model', '/usr/local/bin/hermes', ['model']],
      ['mcp', '/usr/local/bin/hermes', ['mcp', 'list']],
    ]);
  });

  it('falls back to hermes binary when invoked with hermes-acp command', () => {
    const native = new HermesNative();
    const actions = native.getTuiActions({
      command: '/home/dev/.local/bin/hermes-acp',
      env: {},
    });
    expect(actions.map((a) => [a.id, a.command, a.args])).toEqual([
      ['interactive', 'hermes', undefined],
      ['auth', 'hermes', ['auth']],
      ['model', 'hermes', ['model']],
      ['mcp', 'hermes', ['mcp', 'list']],
    ]);
  });
});
