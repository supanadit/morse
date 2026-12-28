import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OpenClawNative,
  normalizeOpenClawSessionKey,
  parseOpenClawModelsOutput,
  resolveOpenClawStateDir,
} from './openclaw.js';

describe('OpenClawNative', () => {
  it('resolves OPENCLAW_STATE_DIR, OPENCLAW_HOME, and default ~/.openclaw', () => {
    expect(resolveOpenClawStateDir({ HOME: '/home/dev' })).toBe(
      join('/home/dev', '.openclaw'),
    );
    expect(
      resolveOpenClawStateDir({
        HOME: '/home/dev',
        OPENCLAW_HOME: '/custom/home',
      }),
    ).toBe(join('/custom/home', '.openclaw'));
    expect(
      resolveOpenClawStateDir({
        HOME: '/home/dev',
        OPENCLAW_HOME: '/custom/home',
        OPENCLAW_STATE_DIR: '/custom/state',
      }),
    ).toBe('/custom/state');
    expect(
      resolveOpenClawStateDir({
        HOME: '/home/dev',
        OPENCLAW_HOME: '   ',
        OPENCLAW_STATE_DIR: '   ',
      }),
    ).toBe(join('/home/dev', '.openclaw'));
  });

  it('exposes config and data directories under the OpenClaw state dir', () => {
    const native = new OpenClawNative();
    expect(native.engineId).toBe('openclaw');
    expect(
      native.resolveConfigDirs({ OPENCLAW_STATE_DIR: '/custom/openclaw' }),
    ).toEqual({
      configDirs: ['/custom/openclaw'],
      dataDirs: ['/custom/openclaw'],
    });
  });

  it('returns interactive, onboard, auth, and mcp TUI actions', () => {
    const native = new OpenClawNative();
    const actions = native.getTuiActions({
      command: '/usr/local/bin/openclaw',
      env: {},
    });
    expect(actions.map((a) => [a.id, a.command, a.args])).toEqual([
      ['interactive', '/usr/local/bin/openclaw', ['tui']],
      ['onboard', '/usr/local/bin/openclaw', ['onboard']],
      ['auth', '/usr/local/bin/openclaw', ['models', 'auth']],
      ['mcp', '/usr/local/bin/openclaw', ['mcp', 'list']],
    ]);
  });

  it('parses openclaw models list --json output and skips unavailable entries', () => {
    const catalog = parseOpenClawModelsOutput(
      JSON.stringify({
        count: 3,
        models: [
          {
            key: 'llm-eigen/deepseek-v4-flash',
            name: 'Deepseek V4 Flash',
            input: 'text',
            contextWindow: 1000000,
            available: true,
            tags: [],
          },
          {
            key: 'llm-eigen/glm-5.3',
            name: 'GLM-5.3',
            input: 'text+image',
            contextWindow: 1048576,
            available: true,
            tags: ['default', 'configured'],
          },
          {
            key: 'llm-eigen/offline-model',
            name: 'Offline',
            input: 'text',
            available: false,
            tags: [],
          },
        ],
      }),
    );

    expect(catalog).toEqual({
      currentModelId: 'llm-eigen/glm-5.3',
      models: [
        {
          id: 'llm-eigen/deepseek-v4-flash',
          name: 'Deepseek V4 Flash',
          provider: 'llm-eigen',
          contextWindow: 1000000,
          capabilities: ['text'],
        },
        {
          id: 'llm-eigen/glm-5.3',
          name: 'GLM-5.3',
          provider: 'llm-eigen',
          contextWindow: 1048576,
          capabilities: ['text', 'image'],
        },
      ],
    });
    expect(parseOpenClawModelsOutput('not json')).toEqual({ models: [] });
  });

  it('normalizes bare ACP session UUIDs to acp-bridge keys', () => {
    expect(
      normalizeOpenClawSessionKey('a51f723c-5f80-4742-957e-69bc32d8c4c8'),
    ).toBe('acp-bridge:a51f723c-5f80-4742-957e-69bc32d8c4c8');
    expect(
      normalizeOpenClawSessionKey(
        'acp-bridge:a51f723c-5f80-4742-957e-69bc32d8c4c8',
      ),
    ).toBe('acp-bridge:a51f723c-5f80-4742-957e-69bc32d8c4c8');
    expect(
      normalizeOpenClawSessionKey(
        'agent:main:acp-bridge:a51f723c-5f80-4742-957e-69bc32d8c4c8',
      ),
    ).toBe('agent:main:acp-bridge:a51f723c-5f80-4742-957e-69bc32d8c4c8');
    expect(normalizeOpenClawSessionKey('agent:work:main')).toBe(
      'agent:work:main',
    );
  });
});
