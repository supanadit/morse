import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CopilotNative, resolveCopilotHome } from './copilot.js';

describe('CopilotNative', () => {
  it('resolves COPILOT_HOME override and defaults to ~/.copilot', () => {
    expect(resolveCopilotHome({ HOME: '/home/dev' })).toBe(
      join('/home/dev', '.copilot'),
    );
    expect(
      resolveCopilotHome({
        HOME: '/home/dev',
        COPILOT_HOME: '/custom/copilot',
      }),
    ).toBe('/custom/copilot');
    expect(
      resolveCopilotHome({
        HOME: '/home/dev',
        COPILOT_HOME: '   ',
      }),
    ).toBe(join('/home/dev', '.copilot'));
  });

  it('exposes config and session-state directories under COPILOT_HOME', () => {
    const native = new CopilotNative();
    expect(native.engineId).toBe('copilot');
    expect(
      native.resolveConfigDirs({ COPILOT_HOME: '/custom/copilot' }),
    ).toEqual({
      configDirs: ['/custom/copilot'],
      dataDirs: [join('/custom/copilot', 'session-state')],
    });
  });

  it('returns interactive, login, and mcp TUI actions', () => {
    const native = new CopilotNative();
    const actions = native.getTuiActions({
      command: '/usr/local/bin/copilot',
      env: {},
    });
    expect(actions.map((a) => [a.id, a.command, a.args])).toEqual([
      ['interactive', '/usr/local/bin/copilot', undefined],
      ['login', '/usr/local/bin/copilot', ['login']],
      ['mcp', '/usr/local/bin/copilot', ['mcp', 'list']],
    ]);
  });
});
