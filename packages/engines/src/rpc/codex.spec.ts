import type { EngineEvent } from '@morse/core';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAppServerSession, EngineCodexAppServer } from './codex.js';

const tempDirs: string[] = [];

async function createMockCodexAppServer(options?: {
  omitModels?: boolean;
}): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'morse-codex-appserver-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'mock-codex.mjs');

  await writeFile(
    scriptPath,
    `#!/usr/bin/env node
import { createInterface } from 'node:readline';

const omitModels = ${options?.omitModels ? 'true' : 'false'};
const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  const reply = (result) => send({ id: req.id, result });

  switch (req.method) {
    case 'initialize':
      reply({ userAgent: 'codex/0.180.0' });
      break;
    case 'model/list':
      reply({
        data: omitModels
          ? []
          : [
              {
                model: 'gpt-5-codex',
                displayName: 'GPT-5 Codex',
                isDefault: true,
                supportedReasoningEfforts: [
                  { reasoningEffort: 'low' },
                  { reasoningEffort: 'high' },
                ],
              },
            ],
      });
      break;
    case 'thread/start':
      reply({
        thread: { id: 'thr-1', turns: [] },
        model: omitModels ? undefined : 'gpt-5-codex',
        reasoningEffort: 'high',
      });
      break;
    case 'thread/list':
      reply({
        data: [
          {
            id: 'thr-1',
            cwd: '/tmp/proj',
            name: 'Build app-server engine',
            updatedAt: 1798181396,
          },
        ],
      });
      break;
    case 'thread/fork':
      reply({ thread: { id: 'thr-2', turns: [] } });
      break;
    case 'thread/delete':
    case 'thread/unsubscribe':
    case 'turn/interrupt':
      reply({});
      break;
    case 'account/rateLimits/read':
      reply({
        rateLimits: {
          planType: 'plus',
          primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1798190000 },
        },
      });
      break;
    case 'turn/start': {
      const threadId = req.params.threadId;
      reply({ turn: { id: 'turn-1' } });
      send({ method: 'turn/started', params: { threadId, turn: { id: 'turn-1' } } });
      send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, delta: 'Analyzing...' } });
      send({
        method: 'item/started',
        params: {
          threadId,
          item: { id: 'cmd-1', type: 'commandExecution', command: 'npm test' },
        },
      });
      send({
        method: 'item/completed',
        params: {
          threadId,
          item: { id: 'cmd-1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'ok' },
        },
      });
      send({ method: 'item/agentMessage/delta', params: { threadId, delta: 'Tests pass.' } });
      send({
        method: 'turn/completed',
        params: { threadId, turn: { id: 'turn-1', status: 'completed' } },
      });
      break;
    }
    default:
      send({ id: req.id, error: { code: -32601, message: 'Unknown method' } });
  }
});
`,
  );
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe('EngineCodexAppServer', () => {
  it('manages threads, streaming deltas, tools, fork, list, and delete over codex app-server', async () => {
    const bin = await createMockCodexAppServer();
    const engine = new EngineCodexAppServer({ executablePath: bin });
    expect(engine.transport).toBe('app-server');

    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    engine.onEvent((e) => engineEvents.push(e));

    await engine.start();
    const session = await engine.createSession({ cwd: '/tmp/proj' });
    expect(session).toBeInstanceOf(CodexAppServerSession);
    expect(session.id).toBe('thr-1');
    expect(session.models.map((m) => m.id)).toEqual(['gpt-5-codex']);
    expect(session.thinkingLevels.map((t) => t.id)).toEqual(['low', 'high']);

    session.onEvent((e) => sessionEvents.push(e));
    await session.prompt('run tests');

    expect(
      sessionEvents.map((e) => (e.payload as Record<string, unknown>)['sessionUpdate']),
    ).toEqual([
      'agent_thought_chunk',
      'tool_call',
      'tool_call_update',
      'agent_message_chunk',
    ]);
    expect(engineEvents).toEqual(sessionEvents);

    const listed = await engine.listSessions({ cwd: '/tmp/proj' });
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({
      sessionId: 'thr-1',
      cwd: '/tmp/proj',
      title: 'Build app-server engine',
    });

    const quota = await engine.getQuota();
    expect(quota?.engineId).toBe('codex');
    expect(quota?.description).toBe('Plus Plan');
    expect(quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.75);

    const forked = await engine.forkSession('thr-1', '/tmp/proj');
    expect(forked.id).toBe('thr-2');
    await engine.deleteSession('thr-2');
    await engine.stop();
  });

  it('falls back to $CODEX_HOME/config.toml model when model/list returns empty', async () => {
    const bin = await createMockCodexAppServer({ omitModels: true });
    const codexHome = await mkdtemp(join(tmpdir(), 'morse-codex-home-'));
    tempDirs.push(codexHome);
    await mkdir(codexHome, { recursive: true });
    await writeFile(
      join(codexHome, 'config.toml'),
      'model = "o4-mini"\nmodel_provider = "openai"\nmodel_reasoning_effort = "high"\n',
    );

    const engine = new EngineCodexAppServer({
      executablePath: bin,
      env: { ...process.env, CODEX_HOME: codexHome },
    });
    expect(engine.getNativeConfigDirs().configDirs).toEqual([codexHome]);

    await engine.start();
    const session = await engine.createSession({ cwd: codexHome });
    expect(session.models).toEqual([
      { id: 'o4-mini', name: 'o4-mini', provider: 'openai' },
    ]);
    expect(session.currentModelId).toBe('o4-mini');
    await engine.stop();
  });
});
