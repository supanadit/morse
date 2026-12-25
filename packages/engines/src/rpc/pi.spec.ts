import type { EngineEvent } from '@morse/core';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EnginePiRpc } from './pi.js';
import { RpcSession } from './session.js';

const tempDirs: string[] = [];

async function createMockPiRpcBinary(options?: {
  omitModels?: boolean;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-pi-rpc-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'mock-pi.mjs');

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const omitModels = ${options?.omitModels ? 'true' : 'false'};
let sessionId = 'pi-sess-1';
const rl = createInterface({ input: process.stdin });

const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  const reply = (data) =>
    send({ type: 'response', id: cmd.id, command: cmd.type, success: true, data });

  switch (cmd.type) {
    case 'get_state':
      reply({
        sessionId,
        model: omitModels ? undefined : { provider: 'anthropic', id: 'claude-sonnet-4' },
        thinkingLevel: 'medium',
      });
      break;
    case 'get_available_models':
      reply({
        models: omitModels
          ? []
          : [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
      });
      break;
    case 'get_available_thinking_levels':
      reply({ levels: ['off', 'medium', 'high'] });
      break;
    case 'get_commands':
      reply({ commands: [{ name: 'compact', description: 'Compact history' }] });
      break;
    case 'set_model':
      reply({ provider: cmd.provider, modelId: cmd.modelId });
      break;
    case 'set_thinking_level':
      reply({ level: cmd.level });
      break;
    case 'clone':
    case 'fork':
      sessionId = 'pi-sess-forked';
      reply({ sessionId });
      break;
    case 'prompt':
      reply({});
      send({ type: 'agent_start' });
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'thinking_delta', delta: 'Let me check' },
      });
      send({
        type: 'tool_execution_start',
        toolCallId: 'tc-1',
        toolName: 'read',
        args: { path: 'README.md' },
      });
      send({
        type: 'tool_execution_end',
        toolCallId: 'tc-1',
        isError: false,
        result: { content: [{ type: 'text', text: 'hello' }] },
      });
      send({
        type: 'message_update',
        assistantMessageEvent: { type: 'text_delta', delta: 'Done!' },
        usage: { input: 10, output: 5, totalTokens: 15 },
      });
      send({ type: 'agent_end' });
      break;
    case 'abort':
      reply({});
      break;
    default:
      send({
        type: 'response',
        id: cmd.id,
        command: cmd.type,
        success: false,
        error: 'Unknown command: ' + cmd.type,
      });
  }
});
`,
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe('EnginePiRpc', () => {
  it('streams normalized events and manages model, thinking, fork, and native session listing', async () => {
    const bin = await createMockPiRpcBinary();
    const home = await mkdtemp(join(tmpdir(), 'morse-pi-home-'));
    tempDirs.push(home);

    const projDir = join(home, 'proj');
    const agentDir = join(home, '.pi', 'agent');
    const sessionsDir = join(agentDir, 'sessions', 'proj');
    await mkdir(projDir, { recursive: true });
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          anthropic: {
            models: [
              {
                id: 'claude-sonnet-4',
                name: 'Claude Sonnet 4',
                contextWindow: 200_000,
                maxTokens: 16_384,
                input: ['text', 'image'],
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      join(sessionsDir, '2026-12-25_pi-sess-1.jsonl'),
      [
        JSON.stringify({
          type: 'session',
          id: 'pi-sess-1',
          cwd: projDir,
          timestamp: '2026-12-25T10:00:00.000Z',
        }),
        JSON.stringify({
          type: 'message',
          id: 'u1',
          timestamp: '2026-12-25T10:01:00.000Z',
          message: { role: 'user', content: 'Fix tests' },
        }),
      ].join('\n'),
    );

    const engine = new EnginePiRpc({
      executablePath: bin,
      env: { ...process.env, HOME: home },
    });
    expect(engine.transport).toBe('rpc');
    expect(engine.getNativeConfigDirs().configDirs).toEqual([agentDir]);

    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    engine.onEvent((e) => engineEvents.push(e));

    await engine.start();
    const session = await engine.createSession({ cwd: projDir });
    expect(session).toBeInstanceOf(RpcSession);
    expect(session.id).toBe('pi-sess-1');
    expect(session.models[0]).toMatchObject({
      id: 'anthropic/claude-sonnet-4',
      contextWindow: 200_000,
      outputLimit: 16_384,
      capabilities: ['text', 'image'],
    });
    expect(session.thinkingLevels.map((t) => t.id)).toEqual([
      'off',
      'medium',
      'high',
    ]);
    expect(session.commands).toEqual([
      { name: 'compact', description: 'Compact history' },
    ]);

    session.onEvent((e) => sessionEvents.push(e));
    await session.prompt('hello');

    expect(
      sessionEvents.map((e) => (e.payload as Record<string, unknown>)['sessionUpdate']),
    ).toEqual([
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
      'usage_update',
    ]);
    expect(engineEvents).toEqual(sessionEvents);

    await session.setModel('anthropic/claude-sonnet-4');
    await session.setThinkingLevel('high');
    expect(session.currentThinkingLevel).toBe('high');

    const listed = await engine.listSessions({ cwd: projDir });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: 'pi-sess-1',
      cwd: projDir,
      title: 'Fix tests',
    });

    const forked = await engine.forkSession('pi-sess-1', projDir);
    expect(forked.id).toBe('pi-sess-forked');

    await engine.stop();
  });

  it('falls back to ~/.pi/agent/models.json when RPC reports no models', async () => {
    const bin = await createMockPiRpcBinary({ omitModels: true });
    const home = await mkdtemp(join(tmpdir(), 'morse-pi-fallback-'));
    tempDirs.push(home);

    const agentDir = join(home, '.pi', 'agent');
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      join(agentDir, 'models.json'),
      JSON.stringify({
        providers: {
          openai: {
            models: [
              { id: 'gpt-5', name: 'GPT-5', contextWindow: 128_000 },
            ],
          },
        },
      }),
    );

    const engine = new EnginePiRpc({
      executablePath: bin,
      env: { ...process.env, HOME: home },
    });
    await engine.start();
    const session = await engine.createSession({ cwd: home });
    expect(session.models).toEqual([
      {
        id: 'openai/gpt-5',
        name: 'GPT-5',
        provider: 'openai',
        contextWindow: 128_000,
      },
    ]);
    expect(session.currentModelId).toBe('openai/gpt-5');
    await engine.stop();
  });
});
