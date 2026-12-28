import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  OpenClawNative,
  extractOpenClawSessionIdentity,
  normalizeOpenClawSessionKey,
  openClawGatewaySessionToSummary,
  parseOpenClawGatewaySessionsOutput,
  parseOpenClawModelsOutput,
  resolveOpenClawStateDir,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
  stripOpenClawWorkingDirPrefix,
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

  it('extracts canonical bare session identity from acp-bridge keys', () => {
    const uuid = '5f4860ef-be86-417a-8cbe-3a2c1c11be23';
    expect(extractOpenClawSessionIdentity(uuid)).toBe(uuid);
    expect(extractOpenClawSessionIdentity(`acp-bridge:${uuid}`)).toBe(uuid);
    expect(
      extractOpenClawSessionIdentity(`agent:main:acp-bridge:${uuid}`),
    ).toBe(uuid);
    expect(
      extractOpenClawSessionIdentity(`agent:work:acp-bridge:${uuid}`),
    ).toBe(uuid);
    expect(extractOpenClawSessionIdentity('agent:main:main')).toBe(
      'agent:main:main',
    );
    expect(extractOpenClawSessionIdentity('   ')).toBeUndefined();
  });

  it('sanitizes OpenClaw fallback key titles and [Working directory: ...] prefixes', () => {
    const key = 'agent:main:acp-bridge:5f4860ef-be86-417a-8cbe-3a2c1c11be23';
    expect(sanitizeOpenClawSessionTitle(key, key)).toBeUndefined();
    expect(
      sanitizeOpenClawSessionTitle('acp-bridge:5f4860ef-be86-417a-8cbe-3a2c1c11be23', key),
    ).toBeUndefined();
    expect(
      sanitizeOpenClawSessionTitle('[Working directory: ~] Did you know i write morse ?', key),
    ).toBe('Did you know i write morse ?');
    expect(
      stripOpenClawWorkingDirPrefix('[Working directory: ~]\n\nDid you know i write morse ?'),
    ).toBe('Did you know i write morse ?');
    expect(stripOpenClawWorkingDirPrefix('[Working directory: ~]')).toBe('');
  });

  it('strips [Working directory: ...] prefixes from replayed user_message_chunk events only at turn start', () => {
    const events = [
      {
        type: 'session/update',
        payload: {
          sessionUpdate: 'user_message_chunk',
          content: {
            type: 'text',
            text: '[Working directory: ~]\n\nDid you know i write morse ?',
          },
        },
      },
      {
        type: 'session/update',
        payload: {
          sessionUpdate: 'agent_message_chunk',
          content: {
            type: 'text',
            text: 'Yes!',
          },
        },
      },
      {
        type: 'session/update',
        payload: {
          sessionUpdate: 'user_message_chunk',
          text: '[Working directory: ~/Workspaces/morse]\n\nSecond turn',
        },
      },
    ];

    const sanitized = sanitizeOpenClawReplayEvents(events);
    expect(
      (sanitized[0]?.payload as { content: { text: string } }).content.text,
    ).toBe('Did you know i write morse ?');
    expect(
      (sanitized[1]?.payload as { content: { text: string } }).content.text,
    ).toBe('Yes!');
    expect((sanitized[2]?.payload as { text: string }).text).toBe('Second turn');
  });

  it('filters blank gateway sessions and maps populated ones to summaries', () => {
    const stdout = JSON.stringify({
      sessions: [
        {
          key: 'agent:main:acp-bridge:probe-uuid',
          hasMessages: false,
          spawnedCwd: '/repo',
          updatedAt: 1000,
        },
        {
          key: 'agent:main:acp-bridge:chat-uuid',
          hasMessages: true,
          spawnedCwd: '/repo',
          derivedTitle: 'Fix reconcile',
          updatedAt: 2000,
        },
        {
          key: 'agent:main:acp-bridge:untitled-uuid',
          hasMessages: true,
          spawnedCwd: '/repo',
          updatedAt: 3000,
        },
        {
          key: 'agent:main:subagent-uuid',
          hasMessages: true,
          spawnedBy: 'agent:main:acp-bridge:chat-uuid',
          subagentRole: 'researcher',
          updatedAt: 4000,
        },
      ],
    });

    const rows = parseOpenClawGatewaySessionsOutput(stdout);
    expect(rows).toHaveLength(4);
    const summaries = rows
      .map((row) => openClawGatewaySessionToSummary(row))
      .filter((summary) => summary !== undefined);

    expect(summaries).toEqual([
      {
        sessionId: 'chat-uuid',
        cwd: '/repo',
        title: 'Fix reconcile',
        updatedAt: new Date(2000).toISOString(),
      },
      {
        sessionId: 'untitled-uuid',
        cwd: '/repo',
        updatedAt: new Date(3000).toISOString(),
      },
      {
        sessionId: 'agent:main:subagent-uuid',
        cwd: '',
        updatedAt: new Date(4000).toISOString(),
        parentSessionId: 'chat-uuid',
        subagent: true,
      },
    ]);
  });

  it('returns an empty list for malformed gateway sessions output', () => {
    expect(parseOpenClawGatewaySessionsOutput('not json')).toEqual([]);
    expect(parseOpenClawGatewaySessionsOutput('{}')).toEqual([]);
  });
});
