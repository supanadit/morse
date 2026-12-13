import type { EngineEvent } from '@morse/core';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpEngine } from './acp-engine.js';
import { AcpSession } from './acp-session.js';

const tempDirs: string[] = [];

async function createMockAcpServer(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-acp-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'mock-acp.mjs');

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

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
      });
      break;
    case 'session/new':
      reply({ sessionId: 'sess-1' });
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
  await chmod(scriptPath, 0o755);
  return scriptPath;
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
    await session.close();
    await engine.deleteSession('sess-2');
    await engine.stop();
  });
});
