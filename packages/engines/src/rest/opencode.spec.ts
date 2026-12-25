import type { EngineEvent } from '@morse/core';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineOpenCodeRest } from './opencode.js';
import { RestSession } from './session.js';

interface MockOpenCodeServer {
  url: string;
  password: string;
  requests: Array<{ method: string; path: string; body?: unknown }>;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

async function startMockOpenCodeServer(options?: {
  omitProviders?: boolean;
}): Promise<MockOpenCodeServer> {
  const password = 'secret-password';
  const expectedAuth = `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const sseClients = new Set<ServerResponse>();

  const emitSse = (type: string, data: Record<string, unknown>): void => {
    const payload = JSON.stringify({ type, data });
    for (const res of sseClients) {
      res.write(`data: ${payload}\n\n`);
    }
  };

  const server: Server = createServer(async (req, res) => {
    if (req.headers.authorization !== expectedAuth) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const method = req.method ?? 'GET';
    const path = req.url ?? '/';

    if (method === 'GET' && path === '/api/event') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(': connected\n\n');
      sseClients.add(res);
      req.on('close', () => sseClients.delete(res));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const rawBody = Buffer.concat(chunks).toString('utf8');
    const body = rawBody ? JSON.parse(rawBody) : undefined;
    requests.push({ method, path, body });

    const json = (data: unknown, status = 200): void => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ data }));
    };

    if (method === 'GET' && path === '/api/provider') {
      json(
        options?.omitProviders
          ? []
          : [
              {
                id: 'anthropic',
                models: [{ id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }],
              },
            ],
      );
      return;
    }
    if (method === 'GET' && path === '/api/agent') {
      json([
        { name: 'build', title: 'Build' },
        { name: 'plan', title: 'Plan' },
      ]);
      return;
    }
    if (method === 'POST' && path === '/api/session') {
      json({ id: 'oc-rest-1', directory: (body as { directory?: string })?.directory });
      return;
    }
    if (method === 'GET' && path === '/api/session') {
      json([{ id: 'oc-rest-1', directory: '/tmp/proj', title: 'REST Session' }]);
      return;
    }
    if (method === 'POST' && path === '/api/session/oc-rest-1/prompt') {
      json({ accepted: true });
      setTimeout(() => {
        emitSse('session.reasoning.delta', {
          sessionID: 'oc-rest-1',
          delta: 'Thinking...',
        });
        emitSse('session.tool.called', {
          sessionID: 'oc-rest-1',
          callID: 'c1',
          tool: 'shell',
          input: { command: 'ls' },
        });
        emitSse('session.tool.success', {
          sessionID: 'oc-rest-1',
          callID: 'c1',
          output: 'file.ts',
        });
        emitSse('session.text.delta', {
          sessionID: 'oc-rest-1',
          delta: 'All set!',
        });
        emitSse('session.step.ended', {
          sessionID: 'oc-rest-1',
          tokens: { input: 20, output: 10 },
        });
        emitSse('session.execution.succeeded', { sessionID: 'oc-rest-1' });
      }, 10);
      return;
    }
    if (method === 'POST' && path === '/api/session/oc-rest-1/fork') {
      json({ id: 'oc-rest-forked', directory: '/tmp/proj' });
      return;
    }
    if (method === 'POST' && path === '/api/session/oc-rest-1/summarize') {
      json({ summary: 'Compacted summary' });
      return;
    }
    if (
      method === 'POST' &&
      (path === '/api/session/oc-rest-1/model' ||
        path === '/api/session/oc-rest-1/agent' ||
        path === '/api/session/oc-rest-1/interrupt' ||
        path === '/api/session/oc-rest-1/revert/stage' ||
        path === '/api/session/oc-rest-1/revert/commit')
    ) {
      json({});
      return;
    }
    if (method === 'DELETE' && path === '/api/session/oc-rest-forked') {
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  const close = async (): Promise<void> => {
    for (const res of sseClients) {
      res.end();
    }
    sseClients.clear();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  };
  cleanups.push(close);

  return {
    url: `http://127.0.0.1:${port}`,
    password,
    requests,
    close,
  };
}

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe('EngineOpenCodeRest', () => {
  it('drives OpenCode REST + SSE lifecycle and normalizes streamed events', async () => {
    const server = await startMockOpenCodeServer();
    const engine = new EngineOpenCodeRest({
      url: server.url,
      password: server.password,
    });
    expect(engine.transport).toBe('rest');

    const engineEvents: EngineEvent[] = [];
    const sessionEvents: EngineEvent[] = [];
    engine.onEvent((e) => engineEvents.push(e));

    await engine.start();

    const session = await engine.createSession({ cwd: '/tmp/proj' });
    expect(session).toBeInstanceOf(RestSession);
    expect(session.id).toBe('oc-rest-1');
    expect(session.models.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4']);
    expect(session.modes.map((m) => m.id)).toEqual(['build', 'plan']);

    session.onEvent((e) => sessionEvents.push(e));
    await session.prompt('check files');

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
    await session.setMode('plan');
    expect(session.currentModeId).toBe('plan');

    const listed = await engine.listSessions({ cwd: '/tmp/proj' });
    expect(listed.map((s) => s.sessionId)).toEqual(['oc-rest-1']);

    const compact = await engine.compactSession('oc-rest-1', '/tmp/proj');
    expect(compact).toEqual({ summary: 'Compacted summary' });

    await engine.revertSession('oc-rest-1', 'msg-1', '/tmp/proj');
    const forked = await engine.forkSession('oc-rest-1', '/tmp/proj');
    expect(forked.id).toBe('oc-rest-forked');
    await engine.deleteSession('oc-rest-forked');

    await engine.stop();
  });

  it('falls back to ~/.opencode/opencode.json when REST server reports no providers', async () => {
    const server = await startMockOpenCodeServer({ omitProviders: true });
    const home = await mkdtemp(join(tmpdir(), 'morse-oc-rest-home-'));
    cleanups.push(() => rm(home, { recursive: true, force: true }));

    const configDir = join(home, '.opencode');
    await mkdir(configDir, { recursive: true });
    await writeFile(
      join(configDir, 'opencode.json'),
      JSON.stringify({
        provider: {
          custom: {
            models: {
              'my-model': {
                name: 'My Model',
                limit: { context: 64_000, output: 8_192 },
              },
            },
          },
        },
      }),
    );

    const engine = new EngineOpenCodeRest({
      url: server.url,
      password: server.password,
      env: { HOME: home, XDG_CONFIG_HOME: join(home, '.config') },
    });
    expect(engine.getNativeConfigDirs().configDirs).toEqual([
      join(home, '.config', 'opencode'),
      join(home, '.opencode'),
    ]);

    await engine.start();
    const session = await engine.createSession({ cwd: '/tmp/proj' });
    expect(session.models.some((m) => m.id === 'custom/my-model')).toBe(true);
    const custom = session.models.find((m) => m.id === 'custom/my-model');
    expect(custom).toMatchObject({
      provider: 'custom',
      name: 'My Model',
      contextWindow: 64_000,
      outputLimit: 8_192,
    });
    await engine.stop();
  });
});
