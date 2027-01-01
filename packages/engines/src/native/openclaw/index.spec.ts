import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { zstdCompressSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { EngineOpenClaw } from '../../acp/openclaw.js';
import {
  OpenClawNative,
  buildOpenClawSessionHistoryFromEvents,
  decodeOpenClawTranscriptEvent,
  extractOpenClawSessionIdentity,
  normalizeOpenClawSessionKey,
  openClawGatewaySessionToSummary,
  parseOpenClawGatewaySessionsOutput,
  parseOpenClawModelsOutput,
  parseOpenClawSessionProcessesResult,
  readOpenClawSessionHistory,
  readOpenClawSessionHistoryFromDb,
  resolveOpenClawStateDir,
  sanitizeOpenClawReplayEvents,
  sanitizeOpenClawSessionTitle,
  stripOpenClawWorkingDirPrefix,
} from './index.js';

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

  it('reconstructs history from transcript events, merging wake continuations and skipping synthetic prompts', () => {
    const events = [
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      {
        type: 'message',
        id: 'u1',
        message: {
          role: 'user',
          content: '[Working directory: ~]\n\nWhich are not pulled or behind origin',
          provenance: { kind: 'external_user' },
          timestamp: 1000,
        },
      },
      {
        type: 'message',
        id: 'a1',
        message: {
          role: 'assistant',
          provider: 'llm-eigen',
          model: 'deepseek-v4-flash',
          timestamp: 2000,
          usage: {
            input: 100,
            output: 10,
            reasoningTokens: 5,
            cacheRead: 2,
            cacheWrite: 1,
            totalTokens: 112,
          },
          content: [
            { type: 'thinking', thinking: 'Need to scan repositories.' },
            { type: 'text', text: 'Fetching all Eigen repos — read-only.' },
            {
              type: 'toolCall',
              id: 'call-1',
              name: 'exec',
              arguments: { command: 'git fetch --all', title: 'Scan repos' },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'nested-1',
        message: {
          role: 'custom',
          customType: 'openclaw.nested-tool.v1',
          details: {
            toolCallId: 'tool_call:nested:1',
            parentToolCallId: 'call-1',
            toolName: 'skills_read',
            input: { name: 'eigen-devops' },
            result: {
              content: [{ type: 'text', text: 'nested skill content' }],
            },
            isError: false,
          },
          timestamp: 2100,
        },
      },
      {
        type: 'message',
        id: 'tr1',
        message: {
          role: 'toolResult',
          toolCallId: 'call-1',
          toolName: 'exec',
          content: [{ type: 'text', text: 'Command still running...' }],
          isError: false,
          timestamp: 2500,
        },
      },
      {
        type: 'message',
        id: 'a2',
        message: {
          role: 'assistant',
          provider: 'llm-eigen',
          model: 'deepseek-v4-flash',
          timestamp: 2600,
          usage: { input: 120, output: 20, totalTokens: 142 },
          content: [
            { type: 'thinking', thinking: 'Wait for the exec to wake us.' },
            {
              type: 'toolCall',
              id: 'call-2',
              name: 'sessions_yield',
              arguments: { acknowledgment: 'Scanning repos' },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'tr2',
        message: {
          role: 'toolResult',
          toolCallId: 'call-2',
          toolName: 'sessions_yield',
          content: [{ type: 'text', text: '{"status":"yielded"}' }],
          isError: false,
          timestamp: 2700,
        },
      },
      {
        type: 'custom_message',
        customType: 'openclaw.sessions_yield',
        content: 'Waiting on exec',
      },
      {
        type: 'message',
        id: 'shell-outcome',
        message: {
          role: 'custom',
          customType: 'openclaw:shell-approval-outcome',
          details: { toolCallId: 'call-1', kind: 'exited', exitCode: 0 },
          timestamp: 3000,
        },
      },
      {
        type: 'message',
        id: 'wake-user',
        message: {
          role: 'user',
          content: 'Exec completed (good-har, code 0, 53s), last 2000 chars...',
          provenance: { kind: 'internal_system' },
          timestamp: 3100,
        },
      },
      {
        type: 'message',
        id: 'a3',
        message: {
          role: 'assistant',
          provider: 'llm-eigen',
          model: 'deepseek-v4-flash',
          timestamp: 3200,
          usage: { input: 130, output: 40, totalTokens: 170 },
          content: [
            { type: 'thinking', thinking: 'Read the scan log.' },
            {
              type: 'toolCall',
              id: 'call-3',
              name: 'read',
              arguments: { path: '/tmp/openclaw-scan.log' },
            },
          ],
        },
      },
      {
        type: 'message',
        id: 'tr3',
        message: {
          role: 'toolResult',
          toolCallId: 'call-3',
          toolName: 'read',
          content: [{ type: 'text', text: 'behind=29 ahead=1' }],
          isError: false,
          timestamp: 3300,
        },
      },
      {
        type: 'message',
        id: 'a4',
        message: {
          role: 'assistant',
          provider: 'llm-eigen',
          model: 'deepseek-v4-flash',
          timestamp: 3400,
          usage: {
            input: 200,
            output: 100,
            reasoningTokens: 3,
            totalTokens: 303,
          },
          content: [
            { type: 'thinking', thinking: 'Report the results.' },
            { type: 'text', text: 'Scanned 98 repos: 29 behind origin.' },
          ],
        },
      },
      {
        type: 'message',
        id: 'u2',
        message: {
          role: 'user',
          content: 'Hello',
          provenance: { kind: 'external_user' },
          timestamp: 4000,
        },
      },
      {
        type: 'message',
        id: 'a5',
        message: {
          role: 'assistant',
          provider: 'llm-eigen',
          model: 'deepseek-v4-flash',
          timestamp: 4100,
          usage: { input: 250, output: 50, totalTokens: 300 },
          content: [{ type: 'text', text: 'Hello. Repo scan done.' }],
        },
      },
    ];

    const history = buildOpenClawSessionHistoryFromEvents(events, {
      streaming: true,
    });

    expect(history).toBeDefined();
    expect(history?.streaming).toBe(true);
    expect(history?.currentModelId).toBe('llm-eigen/deepseek-v4-flash');
    expect(history?.messages).toHaveLength(4);

    const [userTurn, assistantTurn, helloUser, helloAssistant] =
      history?.messages ?? [];
    expect(userTurn).toMatchObject({
      id: 'u1',
      role: 'user',
      text: 'Which are not pulled or behind origin',
    });
    expect(helloUser).toMatchObject({
      id: 'u2',
      role: 'user',
      text: 'Hello',
    });
    expect(helloAssistant?.text).toBe('Hello. Repo scan done.');

    expect(assistantTurn?.role).toBe('assistant');
    expect(assistantTurn?.id).toBe('a1');
    expect(assistantTurn?.text).toContain(
      'Fetching all Eigen repos — read-only.',
    );
    expect(assistantTurn?.text).toContain('Scanned 98 repos: 29 behind origin.');
    expect(
      history?.messages.some(
        (message) => message.text.includes('Exec completed'),
      ),
    ).toBe(false);

    const steps = assistantTurn?.steps ?? [];
    const stepById = new Map(steps.map((step) => [step.id, step]));
    expect(stepById.get('call-1')).toMatchObject({
      kind: 'tool',
      title: 'Exec',
      output: 'Command still running...',
      status: 'completed',
    });
    expect(stepById.get('tool_call:nested:1')).toMatchObject({
      kind: 'tool',
      title: 'Skills_read',
      output: 'nested skill content',
      status: 'completed',
    });
    expect(stepById.get('call-2')).toMatchObject({
      kind: 'tool',
      title: 'Sessions_yield',
      output: '{"status":"yielded"}',
      status: 'completed',
    });
    expect(stepById.get('call-3')).toMatchObject({
      kind: 'tool',
      title: 'Read',
      output: 'behind=29 ahead=1',
      status: 'completed',
    });
    expect(
      steps.some(
        (step) =>
          step.kind === 'thought' &&
          step.content === 'Read the scan log.' &&
          step.status === 'completed',
      ),
    ).toBe(true);

    expect(history?.usage).toEqual({
      inputTokens: 800,
      outputTokens: 220,
      reasoningTokens: 8,
      cacheReadTokens: 2,
      cacheWriteTokens: 1,
      contextTokens: 300,
    });
  });

  it('decodes JSON and zstd OpenClaw transcript event rows', () => {
    expect(
      decodeOpenClawTranscriptEvent({
        event_json: JSON.stringify({ type: 'message' }),
      }),
    ).toEqual({ type: 'message' });
    const compressed = zstdCompressSync(
      Buffer.from(JSON.stringify({ type: 'message', id: 'z' }), 'utf8'),
    );
    expect(
      decodeOpenClawTranscriptEvent({
        event_json: null,
        event_zstd: compressed,
      }),
    ).toEqual({ type: 'message', id: 'z' });
    expect(decodeOpenClawTranscriptEvent({ event_json: 'not json' })).toBeUndefined();
    expect(decodeOpenClawTranscriptEvent({ event_json: null })).toBeUndefined();
  });

  it('reads OpenClaw history from the local agent transcript database', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'openclaw-history-'));
    const agentDir = join(stateDir, 'agents', 'main', 'agent');
    mkdirSync(agentDir, { recursive: true });
    const dbPath = join(agentDir, 'openclaw-agent.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE session_windows (
        session_id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        status TEXT,
        model_provider TEXT,
        model TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE transcript_events (
        session_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        event_json TEXT,
        event_zstd BLOB,
        PRIMARY KEY (session_id, seq)
      );
      CREATE TABLE session_transcript_active_events (
        session_id TEXT NOT NULL,
        active_position INTEGER NOT NULL,
        event_seq INTEGER NOT NULL,
        PRIMARY KEY (session_id, active_position)
      );
    `);

    const sessionKey =
      'agent:main:acp-bridge:0a520c1d-c7c1-4385-bba0-3f3bc57ba8f3';
    db.prepare(
      `INSERT INTO session_windows
        (session_id, session_key, status, model_provider, model, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      'openclaw-session-1',
      sessionKey,
      'done',
      'llm-eigen',
      'deepseek-v4-flash',
      10,
    );

    const userEvent = {
      type: 'message',
      id: 'u1',
      message: {
        role: 'user',
        content: '[Working directory: ~]\n\nRun the scan',
        provenance: { kind: 'external_user' },
        timestamp: 1000,
      },
    };
    const assistantStartEvent = {
      type: 'message',
      id: 'a1',
      message: {
        role: 'assistant',
        provider: 'llm-eigen',
        model: 'deepseek-v4-flash',
        timestamp: 2000,
        usage: { input: 100, output: 10, totalTokens: 110 },
        content: [
          { type: 'text', text: 'Fetching repos...' },
          {
            type: 'toolCall',
            id: 'call-1',
            name: 'exec',
            arguments: { command: 'git fetch' },
          },
        ],
      },
    };
    const toolResultEvent = {
      type: 'message',
      id: 'tr1',
      message: {
        role: 'toolResult',
        toolCallId: 'call-1',
        toolName: 'exec',
        content: [{ type: 'text', text: 'done' }],
        isError: false,
        timestamp: 2500,
      },
    };
    const assistantFinalEvent = {
      type: 'message',
      id: 'a2',
      message: {
        role: 'assistant',
        provider: 'llm-eigen',
        model: 'deepseek-v4-flash',
        timestamp: 3000,
        usage: { input: 120, output: 30, totalTokens: 150 },
        content: [{ type: 'text', text: 'Final report.' }],
      },
    };
    const wakeUserEvent = {
      type: 'message',
      id: 'wake-user',
      message: {
        role: 'user',
        content: 'Exec completed (code 0)',
        provenance: { kind: 'internal_system' },
        timestamp: 2800,
      },
    };

    const insertEvent = db.prepare(
      `INSERT INTO transcript_events (session_id, seq, event_json, event_zstd)
       VALUES (?, ?, ?, ?)`,
    );
    insertEvent.run(
      'openclaw-session-1',
      0,
      JSON.stringify({ type: 'session', id: 'openclaw-session-1' }),
      null,
    );
    insertEvent.run(
      'openclaw-session-1',
      1,
      JSON.stringify(userEvent),
      null,
    );
    insertEvent.run(
      'openclaw-session-1',
      2,
      JSON.stringify(assistantStartEvent),
      null,
    );
    insertEvent.run(
      'openclaw-session-1',
      3,
      JSON.stringify(toolResultEvent),
      null,
    );
    insertEvent.run(
      'openclaw-session-1',
      4,
      JSON.stringify(wakeUserEvent),
      null,
    );
    insertEvent.run(
      'openclaw-session-1',
      5,
      null,
      zstdCompressSync(
        Buffer.from(JSON.stringify(assistantFinalEvent), 'utf8'),
      ),
    );
    const insertActive = db.prepare(
      `INSERT INTO session_transcript_active_events
        (session_id, active_position, event_seq)
       VALUES (?, ?, ?)`,
    );
    [1, 2, 3, 4, 5].forEach((seq, position) => {
      insertActive.run('openclaw-session-1', position, seq);
    });
    db.close();

    try {
      const sessionId = '0a520c1d-c7c1-4385-bba0-3f3bc57ba8f3';
      const history = readOpenClawSessionHistory(sessionId, {
        OPENCLAW_STATE_DIR: stateDir,
      });

      expect(history?.currentModelId).toBe('llm-eigen/deepseek-v4-flash');
      expect(history?.streaming).toBe(false);
      expect(history?.messages).toHaveLength(2);
      expect(history?.messages[0]).toMatchObject({
        id: 'u1',
        role: 'user',
        text: 'Run the scan',
      });
      expect(history?.messages[1]?.id).toBe('a1');
      expect(history?.messages[1]?.text).toContain('Fetching repos...');
      expect(history?.messages[1]?.text).toContain('Final report.');
      const execStep = history?.messages[1]?.steps?.find(
        (step) => step.id === 'call-1',
      );
      expect(execStep?.output).toBe('done');
      expect(history?.usage).toMatchObject({
        inputTokens: 220,
        outputTokens: 40,
        contextTokens: 150,
      });

      expect(
        readOpenClawSessionHistory(`acp-bridge:${sessionId}`, {
          OPENCLAW_STATE_DIR: stateDir,
        }),
      ).toBeDefined();
      expect(
        readOpenClawSessionHistory(sessionKey, {
          OPENCLAW_STATE_DIR: stateDir,
        }),
      ).toBeDefined();
      expect(
        readOpenClawSessionHistory('missing-session', {
          OPENCLAW_STATE_DIR: stateDir,
        }),
      ).toBeUndefined();
      expect(
        readOpenClawSessionHistory(sessionId, {
          OPENCLAW_STATE_DIR: join(stateDir, 'missing'),
        }),
      ).toBeUndefined();

      const engine = new EngineOpenClaw({
        env: { ...process.env, OPENCLAW_STATE_DIR: stateDir },
      });
      const engineHistory = await engine.readHistory(sessionId);
      expect(engineHistory?.messages).toHaveLength(2);
      expect(engineHistory?.messages[1]?.text).toContain('Final report.');

      const updateDb = new DatabaseSync(dbPath);
      updateDb
        .prepare(
          `UPDATE session_windows SET status = 'running' WHERE session_id = ?`,
        )
        .run('openclaw-session-1');
      updateDb.close();
      expect(
        readOpenClawSessionHistory(sessionId, {
          OPENCLAW_STATE_DIR: stateDir,
        })?.streaming,
      ).toBe(true);
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('keeps delivery mirrors, automation results, and run-failed-before-reply standalone without model overwrite or usage', () => {
    const events = [
      {
        type: 'message',
        id: 'u1',
        message: {
          role: 'user',
          content: 'Update memory',
          provenance: { kind: 'external_user' },
          timestamp: 1000,
        },
      },
      {
        type: 'message',
        id: 'a1',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          timestamp: 2000,
          usage: { input: 100, output: 20, totalTokens: 120 },
          content: [{ type: 'text', text: 'Done updating.' }],
        },
      },
      {
        type: 'message',
        id: 'mirror-1',
        message: {
          role: 'assistant',
          provider: 'openclaw',
          model: 'delivery-mirror',
          openclawDeliveryMirror: { plugin: 'memory' },
          timestamp: 3000,
          usage: { input: 999, output: 999, totalTokens: 1998 },
          content: [{ type: 'text', text: '💾 Learned: updated workspace-memory-maintenance' }],
        },
      },
      {
        type: 'custom_message',
        id: 'fail-1',
        customType: 'run-failed-before-reply',
        content: 'Run failed before reply',
        details: { error: 'Gateway timeout' },
        timestamp: 4000,
      },
      {
        type: 'message',
        id: 'a2',
        message: {
          role: 'assistant',
          provider: 'anthropic',
          model: 'claude-opus-4-6',
          timestamp: 5000,
          content: [
            {
              type: 'toolCall',
              id: 'call-running',
              name: 'exec',
              arguments: { command: 'sleep 10' },
            },
          ],
        },
      },
    ];

    const history = buildOpenClawSessionHistoryFromEvents(events, {
      streaming: true,
    });
    expect(history).toBeDefined();
    expect(history?.currentModelId).toBe('anthropic/claude-opus-4-6');
    expect(history?.usage).toEqual({
      inputTokens: 100,
      outputTokens: 20,
      contextTokens: 120,
    });
    expect(history?.messages.map((m) => [m.id, m.role, m.systemKind])).toEqual([
      ['u1', 'user', undefined],
      ['a1', 'assistant', undefined],
      ['mirror-1', 'system', 'mirror'],
      ['fail-1', 'system', 'error'],
      ['a2', 'assistant', undefined],
    ]);
    expect(history?.messages[2]?.model).toBeUndefined();
    expect(history?.messages[2]?.text).toBe(
      '💾 Learned: updated workspace-memory-maintenance',
    );
    expect(history?.messages[3]?.text).toBe(
      'Run failed before reply\n\nGateway timeout',
    );
    expect(history?.messages[4]?.steps?.[0]?.status).toBe('running');
  });

  it('does not discover background tasks from exec output or sessions_yield transcripts', () => {
    const events = [
      {
        type: 'message',
        id: 'u1',
        message: { role: 'user', content: 'Scan repos', provenance: { kind: 'external_user' }, timestamp: 1000 },
      },
      {
        type: 'message',
        id: 'a1',
        message: {
          role: 'assistant',
          timestamp: 2000,
          content: [
            { type: 'toolCall', id: 'call-exec', name: 'exec', arguments: { command: 'git fetch --all', title: 'Scan repos' } },
          ],
        },
      },
      {
        type: 'message',
        id: 'tr1',
        message: {
          role: 'toolResult',
          toolCallId: 'call-exec',
          content: [{ type: 'text', text: 'Command still running in background...' }],
          isError: false,
          timestamp: 2100,
        },
      },
      {
        type: 'message',
        id: 'a2',
        message: {
          role: 'assistant',
          timestamp: 2200,
          content: [
            { type: 'toolCall', id: 'call-yield', name: 'sessions_yield', arguments: { acknowledgment: 'Waiting on git fetch' } },
          ],
        },
      },
    ];

    const history = buildOpenClawSessionHistoryFromEvents(events, { streaming: false });
    expect(history?.streaming).toBe(false);
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.activeSubagents).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
  });

  it('does not mix session_windows subagents into readHistory and parses live sessions.processes.list RPC responses', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_windows (
        session_id TEXT,
        session_key TEXT,
        parent_session_key TEXT,
        label TEXT,
        status TEXT,
        model_provider TEXT,
        model TEXT,
        updated_at INTEGER
      );
      CREATE TABLE session_transcript_active_events (
        session_id TEXT,
        event_seq INTEGER,
        active_position INTEGER
      );
      CREATE TABLE transcript_events (
        session_id TEXT,
        seq INTEGER,
        event_json TEXT,
        event_zstd BLOB
      );
    `);
    const parentKey = 'agent:main:parent-1';
    db.prepare(
      'INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('parent-int', parentKey, null, 'Parent', 'idle', 'p', 'm', 1000);
    db.prepare(
      'INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    ).run('child-live', 'agent:main:child-live', parentKey, 'Live child', 'running', 'p', 'm', 1100);
    db.prepare(
      'INSERT INTO transcript_events VALUES (?, ?, ?, ?)',
    ).run(
      'parent-int',
      1,
      JSON.stringify({
        type: 'message',
        id: 'm1',
        message: { role: 'user', content: 'Spawn', timestamp: 1000 },
      }),
      null,
    );

    const history = readOpenClawSessionHistoryFromDb(db, parentKey);
    expect(history?.backgroundActive).toBeUndefined();
    expect(history?.backgroundTasks).toBeUndefined();
    db.close();

    const parsed = parseOpenClawSessionProcessesResult(
      JSON.stringify({
        sessionId: 'aa0a5224-57bf-4094-86fb-faeedd3b6bb8',
        truncated: false,
        processes: [
          {
            processId: 'p-live',
            instanceId: 'inst-1',
            name: 'npm run build',
            status: 'running',
            startedAt: 1700000000000,
            tail: 'line 1\ncompiling...',
            truncated: false,
            canStop: true,
          },
          {
            processId: 'p-done',
            instanceId: 'inst-2',
            name: 'old command',
            status: 'completed',
            startedAt: 1699999000000,
            endedAt: 1699999010000,
            tail: 'done',
            truncated: false,
            canStop: false,
          },
        ],
      }),
    );
    expect(parsed?.sessionId).toBe('aa0a5224-57bf-4094-86fb-faeedd3b6bb8');
    expect(parsed?.processes.map((p) => [p.processId, p.status])).toEqual([
      ['p-live', 'running'],
      ['p-done', 'completed'],
    ]);
  });

  it('detects active runs from session_nodes.lifecycleRunId when session_windows.status is null', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`
      CREATE TABLE session_windows (
        session_id TEXT,
        session_key TEXT,
        status TEXT,
        model_provider TEXT,
        model TEXT,
        updated_at INTEGER
      );
      CREATE TABLE session_nodes (
        session_key TEXT,
        current_session_id TEXT,
        entry_json TEXT
      );
      CREATE TABLE session_transcript_active_events (
        session_id TEXT,
        event_seq INTEGER,
        active_position INTEGER
      );
      CREATE TABLE transcript_events (
        session_id TEXT,
        seq INTEGER,
        event_json TEXT,
        event_zstd BLOB
      );
    `);

    const sessionKey = 'agent:main:acp-bridge:5daab257-eb99-409f-9647-7d028de381d9';
    db.prepare(
      'INSERT INTO session_windows VALUES (?, ?, ?, ?, ?, ?)',
    ).run('internal-1', sessionKey, null, 'llm-eigen', 'deepseek-v4-flash', 1000);
    db.prepare(
      'INSERT INTO session_nodes VALUES (?, ?, ?)',
    ).run(
      sessionKey,
      'internal-1',
      JSON.stringify({
        activeWriterRunId: '6317cb08-1b92-4d87-a859-9ccd25771e07',
        lifecycleRunId: '6317cb08-1b92-4d87-a859-9ccd25771e07',
      }),
    );
    db.prepare(
      'INSERT INTO transcript_events VALUES (?, ?, ?, ?)',
    ).run(
      'internal-1',
      1,
      JSON.stringify({
        type: 'message',
        id: 'm1',
        message: { role: 'user', content: 'Hello ?', timestamp: 1000 },
      }),
      null,
    );

    const active = readOpenClawSessionHistoryFromDb(db, sessionKey);
    expect(active?.streaming).toBe(true);

    // Once lifecycleRunId clears, activeWriterRunId alone must NOT keep streaming true.
    db.prepare(
      'UPDATE session_nodes SET entry_json = ? WHERE session_key = ?',
    ).run(
      JSON.stringify({
        activeWriterRunId: '6317cb08-1b92-4d87-a859-9ccd25771e07',
      }),
      sessionKey,
    );
    const settled = readOpenClawSessionHistoryFromDb(db, sessionKey);
    expect(settled?.streaming).toBe(false);
    db.close();
  });
});
