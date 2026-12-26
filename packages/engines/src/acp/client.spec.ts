import { describe, expect, it } from 'vitest';
import { AcpClient } from './client.js';

function mockServerScript(requests: unknown[]): string {
  return [
    "const rl = require('node:readline').createInterface({ input: process.stdin });",
    `const queued = ${JSON.stringify(requests)};`,
    'const responses = [];',
    "rl.on('line', (line) => {",
    '  const msg = JSON.parse(line);',
    "  if (msg.method === 'initialize') {",
    '    console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));',
    '    for (const req of queued) console.log(JSON.stringify(req));',
    '    return;',
    '  }',
    '  responses.push(msg);',
    '  if (responses.length === queued.length) {',
    '    console.log(JSON.stringify({ jsonrpc: "2.0", method: "test/done", params: responses }));',
    '  }',
    '});',
  ].join('\n');
}

async function runWithMockServer(
  requests: unknown[],
  onServerRequest?: (method: string, params: unknown) => Promise<unknown>,
): Promise<unknown[]> {
  const client = new AcpClient({
    command: process.execPath,
    args: ['-e', mockServerScript(requests)],
    onServerRequest,
  });

  const done = new Promise<unknown[]>((resolve) => {
    client.onNotification('test/done', (params) => {
      resolve(params as unknown[]);
    });
  });

  await client.start();
  try {
    return await done;
  } finally {
    await client.dispose();
  }
}

describe('AcpClient incoming requests', () => {
  it('responds to server-initiated session/request_permission without hanging', async () => {
    const written = await runWithMockServer([
      {
        jsonrpc: '2.0',
        id: 'perm-1',
        method: 'session/request_permission',
        params: {
          sessionId: 'sess-1',
          options: [
            { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
            { optionId: 'allow-1', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'allow-all', kind: 'allow_always', name: 'Allow always' },
          ],
        },
      },
      {
        jsonrpc: '2.0',
        id: 42,
        method: 'unknown/method',
        params: {},
      },
    ]);

    expect(written).toEqual([
      {
        jsonrpc: '2.0',
        id: 'perm-1',
        result: { outcome: { outcome: 'cancelled' } },
      },
      {
        jsonrpc: '2.0',
        id: 42,
        error: { code: -32601, message: 'Method not found: unknown/method' },
      },
    ]);
  });

  it('delegates session/request_permission and elicitation/create to onServerRequest', async () => {
    const written = await runWithMockServer(
      [
        {
          jsonrpc: '2.0',
          id: 'perm-2',
          method: 'session/request_permission',
          params: { sessionId: 'sess-1', options: [] },
        },
        {
          jsonrpc: '2.0',
          id: 'elic-1',
          method: 'elicitation/create',
          params: { sessionId: 'sess-1', mode: 'form', message: 'Pick one' },
        },
      ],
      async (method) => {
        if (method === 'session/request_permission') {
          return { outcome: { outcome: 'selected', optionId: 'allow-1' } };
        }
        return { action: 'accept', content: { goal: 'Fix / debug' } };
      },
    );

    expect(written).toEqual([
      {
        jsonrpc: '2.0',
        id: 'perm-2',
        result: { outcome: { outcome: 'selected', optionId: 'allow-1' } },
      },
      {
        jsonrpc: '2.0',
        id: 'elic-1',
        result: { action: 'accept', content: { goal: 'Fix / debug' } },
      },
    ]);
  });
});
