import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { AcpClient } from './acp-client.js';

describe('AcpClient incoming requests', () => {
  it('responds to server-initiated session/request_permission without hanging', () => {
    const client = new AcpClient({ command: 'mock' });
    const written: string[] = [];
    const stdin = new PassThrough();
    stdin.on('data', (chunk: Buffer) => {
      written.push(chunk.toString('utf8'));
    });

    (client as unknown as { child: { stdin: PassThrough } }).child = { stdin };

    const handleLine = (
      client as unknown as { handleLine: (line: string) => void }
    ).handleLine.bind(client);

    handleLine(
      JSON.stringify({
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
      }),
    );

    handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 42,
        method: 'unknown/method',
        params: {},
      }),
    );

    expect(written).toHaveLength(2);
    expect(JSON.parse(written[0]!)).toEqual({
      jsonrpc: '2.0',
      id: 'perm-1',
      result: { outcome: { outcome: 'cancelled' } },
    });
    expect(JSON.parse(written[1]!)).toEqual({
      jsonrpc: '2.0',
      id: 42,
      error: { code: -32601, message: 'Method not found: unknown/method' },
    });
  });

  it('delegates session/request_permission and elicitation/create to onServerRequest', async () => {
    const client = new AcpClient({
      command: 'mock',
      onServerRequest: async (method) => {
        if (method === 'session/request_permission') {
          return { outcome: { outcome: 'selected', optionId: 'allow-1' } };
        }
        return { action: 'accept', content: { goal: 'Fix / debug' } };
      },
    });
    const written: string[] = [];
    const stdin = new PassThrough();
    stdin.on('data', (chunk: Buffer) => {
      written.push(chunk.toString('utf8'));
    });

    (client as unknown as { child: { stdin: PassThrough } }).child = { stdin };
    const handleLine = (
      client as unknown as { handleLine: (line: string) => void }
    ).handleLine.bind(client);

    handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'perm-2',
        method: 'session/request_permission',
        params: { sessionId: 'sess-1', options: [] },
      }),
    );
    handleLine(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 'elic-1',
        method: 'elicitation/create',
        params: { sessionId: 'sess-1', mode: 'form', message: 'Pick one' },
      }),
    );

    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(written).toHaveLength(2);
    expect(JSON.parse(written[0]!)).toEqual({
      jsonrpc: '2.0',
      id: 'perm-2',
      result: { outcome: { outcome: 'selected', optionId: 'allow-1' } },
    });
    expect(JSON.parse(written[1]!)).toEqual({
      jsonrpc: '2.0',
      id: 'elic-1',
      result: { action: 'accept', content: { goal: 'Fix / debug' } },
    });
  });
});
