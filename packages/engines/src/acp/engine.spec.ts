import type { EngineEvent } from '@morse/core';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeMockNodeCli } from '../testing/mock-cli.js';
import { AcpEngine, extractModels, extractModes } from './engine.js';
import { AcpSession } from './session.js';
import type { AcpSessionNewResult } from './types.js';

const tempDirs: string[] = [];

async function createMockAcpServer(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-acp-'));
  tempDirs.push(dir);

  return writeMockNodeCli(
    dir,
    'mock-acp',
    `import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
  };
  const notify = (method, params) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\\n');
  };

  switch (req.method) {
    case 'initialize':
      reply({
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { list: {}, fork: {}, close: {}, delete: {} },
        },
        authMethods: [{ id: 'oauth-personal', name: 'Google' }],
      });
      break;
    case 'authenticate':
      if (req.params?.methodId === 'oauth-personal') {
        notify('mock/authenticated', { methodId: req.params.methodId });
        reply({});
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32000, message: 'Unsupported auth method' },
        }) + '\\n');
      }
      break;
    case 'session/new':
      reply({
        sessionId: 'sess-1',
        modes: {
          currentModeId: 'ask',
          availableModes: [
            { id: 'ask', name: 'Ask' },
            { id: 'plan', name: 'Plan' },
          ],
        },
        configOptions: [
          {
            id: 'effort',
            name: 'Effort',
            category: 'thought_level',
            type: 'select',
            currentValue: 'high',
            options: [
              { value: 'off', name: 'Off' },
              { value: 'high', name: 'High' },
            ],
          },
        ],
      });
      break;
    case 'session/set_mode':
      reply({});
      break;
    case 'session/set_config_option':
      if (req.params?.configId !== 'effort') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32602, message: 'Unknown config option: ' + req.params?.configId },
        }) + '\\n');
        break;
      }
      reply({});
      break;
    case 'session/load':
      reply({});
      break;
    case 'session/list':
      reply({ sessions: [{ sessionId: 'sess-1', cwd: req.params?.cwd ?? '/tmp' }] });
      break;
    case 'session/fork':
      reply({ sessionId: 'sess-2' });
      break;
    case 'session/prompt':
      notify('session/update', {
        sessionId: req.params.sessionId,
        update: { type: 'agent_message_chunk', text: 'hello' },
      });
      reply({ stopReason: 'end_turn' });
      break;
    case 'session/cancel':
      if ('id' in req) {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          error: { code: -32601, message: '"Method not found": session/cancel' },
        }) + '\\n');
        break;
      }
      notify('session/update', {
        sessionId: req.params.sessionId,
        update: { sessionUpdate: 'cancelled' },
      });
      break;
    case 'session/close':
    case 'session/delete':
      reply({});
      break;
    default:
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: req.id,
        error: { code: -32601, message: 'Method not found' },
      }) + '\\n');
  }
});
`,
  );
}

class MockAcpEngine extends AcpEngine {
  readonly id = 'mock';
  readonly name = 'MockACP';
  readonly transport = 'acp';
  readonly command: string;

  constructor(command: string) {
    super({ executablePath: command });
    this.command = command;
  }
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('AcpEngine & AcpSession', () => {
  it('manages session lifecycle and streams updates via AcpClient', async () => {
    const serverPath = await createMockAcpServer();
    const engine = new MockAcpEngine(serverPath);

    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    engine.onEvent((event) => engineEvents.push(event));

    await engine.start();

    const session = await engine.createSession({ cwd: '/tmp/project' });
    expect(session).toBeInstanceOf(AcpSession);
    expect(session.id).toBe('sess-1');
    session.onEvent((event) => sessionEvents.push(event));

    await session.prompt('hi');
    expect(sessionEvents).toEqual([
      {
        type: 'session/update',
        sessionId: 'sess-1',
        payload: { type: 'agent_message_chunk', text: 'hello' },
      },
    ]);
    expect(engineEvents).toEqual(sessionEvents);

    const listed = await engine.listSessions({ cwd: '/tmp/project' });
    expect(listed).toEqual([{ sessionId: 'sess-1', cwd: '/tmp/project' }]);

    const forked = await engine.forkSession('sess-1', '/tmp/project');
    expect(forked.id).toBe('sess-2');

    await session.abort();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(sessionEvents.at(-1)).toEqual({
      type: 'session/update',
      sessionId: 'sess-1',
      payload: { sessionUpdate: 'cancelled' },
    });
    await session.close();
    await engine.deleteSession('sess-2');
    await engine.stop();
  });

  it('authenticates during start when authMethodId is configured and supported', async () => {
    const serverPath = await createMockAcpServer();
    class AuthMockAcpEngine extends MockAcpEngine {
      protected override readonly authMethodId = 'oauth-personal';
    }
    const engine = new AuthMockAcpEngine(serverPath);
    await expect(engine.start()).resolves.toBeUndefined();
    const session = await engine.createSession({ cwd: '/tmp/project' });
    expect(session.id).toBe('sess-1');
    await session.close();
    await engine.stop();
  });

  it('uses session/set_mode for legacy modes and config option id for thinking levels', async () => {
    const serverPath = await createMockAcpServer();
    const engine = new MockAcpEngine(serverPath);
    await engine.start();

    const session = await engine.createSession({ cwd: '/tmp/project' });
    expect(session.modes.map((m) => m.id)).toEqual(['ask', 'plan']);
    expect(session.currentModeId).toBe('ask');
    expect(session.thinkingLevels.map((t) => t.id)).toEqual(['off', 'high']);

    await session.setMode('plan');
    expect(session.currentModeId).toBe('plan');

    await session.setThinkingLevel('off');
    expect(session.currentThinkingLevel).toBe('off');

    await session.close();
    await engine.stop();
  });

  it('uses the engine current model and mode when config options omit currentValue', () => {
    const result: AcpSessionNewResult = {
      sessionId: 'sess-1',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          options: [
            { value: 'build', name: 'Build' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
      models: { currentModelId: 'claude-opus-5-5' },
      modes: { currentModeId: 'plan' },
    };

    expect(extractModels(result).currentModelId).toBe('claude-opus-5-5');
    expect(extractModes(result).currentModeId).toBe('plan');
  });

  it('preselects the first option when the engine reports no current model or mode', () => {
    const result: AcpSessionNewResult = {
      sessionId: 'sess-1',
      configOptions: [
        {
          id: 'model',
          name: 'Model',
          category: 'model',
          type: 'select',
          options: [
            { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
            { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
          ],
        },
        {
          id: 'mode',
          name: 'Mode',
          category: 'mode',
          type: 'select',
          options: [
            { value: 'build', name: 'Build' },
            { value: 'plan', name: 'Plan' },
          ],
        },
      ],
    };

    expect(extractModels(result).currentModelId).toBe('gemini-4-neon');
    expect(extractModes(result).currentModeId).toBe('build');
  });

  it('isolates per-session ACP processes so force-stopping one leaves siblings alive', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'morse-acp-iso-'));
    tempDirs.push(dir);
    const serverPath = await writeMockNodeCli(
      dir,
      'mock-acp-iso',
      `import { createInterface } from 'node:readline';

let seq = 0;
const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  const reply = (result) => {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\\n');
  };
  switch (req.method) {
    case 'initialize':
      reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
      break;
    case 'session/new':
      seq += 1;
      reply({ sessionId: 'iso-' + process.pid + '-' + seq });
      break;
    case 'session/prompt':
      if (req.params.prompt?.[0]?.text === 'hang') {
        // Intentionally never reply to test force kill without timers.
        return;
      }
      reply({ stopReason: 'end_turn' });
      break;
    case 'session/cancel':
      break;
    default:
      reply({});
  }
});
`,
    );

    class IsolatedMockAcpEngine extends MockAcpEngine {
      protected override readonly isolateSessions = true;
    }

    const engine = new IsolatedMockAcpEngine(serverPath);
    await engine.start();
    const s1 = await engine.createSession({ cwd: '/tmp/a' });
    const s2 = await engine.createSession({ cwd: '/tmp/b' });
    expect(s1.id).not.toBe(s2.id);
    expect(s1.isolatedProcess).toBe(true);
    expect(s2.isolatedProcess).toBe(true);

    const hangPromise = s1.prompt('hang').catch(() => {});
    const stopResult = await s1.stop!({ force: true });
    await hangPromise;
    expect(stopResult).toMatchObject({
      status: 'forced',
      method: 'kill',
      guaranteed: true,
    });

    // Sibling session remains completely healthy and responsive.
    await expect(s2.prompt('ping')).resolves.toBeUndefined();
    await s2.close();
    await engine.stop();
  });
});
