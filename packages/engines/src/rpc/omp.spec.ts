import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { writeMockNodeCli } from '../testing/mock-cli.js';
import { EngineOmpRpc } from './omp.js';
import { RpcSession } from './session.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((d) =>
      rm(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }),
    ),
  );
});

describe('EngineOmpRpc', () => {
  it('connects over omp --mode rpc and wires OmpNative quota and session listing', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'morse-omp-rpc-'));
    tempDirs.push(dir);
    const scriptPath = await writeMockNodeCli(
      dir,
      'mock-omp',
      `import { createInterface } from 'node:readline';

if (process.argv[2] === 'usage') {
  process.stdout.write(JSON.stringify({
    generatedAt: Date.UTC(2026, 11, 25, 12, 0, 0),
    reports: [{ provider: 'openai', windows: [{ id: '5h', name: '5h', remainingFraction: 0.9 }] }],
  }));
  process.exit(0);
}

const rl = createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
rl.on('line', (line) => {
  if (!line.trim()) return;
  const cmd = JSON.parse(line);
  const reply = (data) =>
    send({ type: 'response', id: cmd.id, command: cmd.type, success: true, data });
  switch (cmd.type) {
    case 'get_state':
      reply({ sessionId: 'omp-rpc-1', model: { provider: 'openai', id: 'gpt-5' } });
      break;
    case 'get_available_models':
      reply({ models: [{ provider: 'openai', id: 'gpt-5', name: 'GPT-5' }] });
      break;
    case 'get_available_thinking_levels':
      reply({ levels: ['off', 'high'] });
      break;
    case 'get_commands':
      reply({ commands: [] });
      break;
    case 'prompt':
      reply({});
      send({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'Hi from omp' } });
      send({ type: 'agent_end' });
      break;
    default:
      reply({});
  }
});
`,
    );

    const sessionsDir = join(dir, '.omp', 'agent', 'sessions', 'work');
    await mkdir(sessionsDir, { recursive: true });
    await writeFile(
      join(sessionsDir, '2026-12-25_omp-rpc-1.jsonl'),
      JSON.stringify({ type: 'session', id: 'omp-rpc-1', cwd: dir }),
    );

    const engine = new EngineOmpRpc({
      executablePath: scriptPath,
      env: { ...process.env, HOME: dir },
    });
    expect(engine.transport).toBe('rpc');
    expect(engine.capabilities.quota).toBe(true);

    const quota = await engine.getQuota?.();
    expect(quota?.engineId).toBe('omp');
    expect(quota?.groups[0]?.buckets[0]?.remainingFraction).toBe(0.9);

    await engine.start();
    const session = await engine.createSession({ cwd: dir });
    expect(session).toBeInstanceOf(RpcSession);
    expect(session.id).toBe('omp-rpc-1');

    const chunks: string[] = [];
    session.onEvent((e) => {
      const p = e.payload as Record<string, unknown>;
      if (p['sessionUpdate'] === 'agent_message_chunk') {
        chunks.push(String(p['text']));
      }
    });
    await session.prompt('ping');
    expect(chunks).toEqual(['Hi from omp']);

    const listed = await engine.listSessions({ cwd: dir });
    expect(listed.map((s) => s.sessionId)).toEqual(['omp-rpc-1']);

    await engine.stop();
  });
});
