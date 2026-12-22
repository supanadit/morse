import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it } from 'vitest';
import { configureBus, bridge } from './bus.js';

it('keeps unrelated settings and refuses nonlocal endpoints', () => {
  const dir = mkdtempSync(join(tmpdir(), 'morse-bus-'));
  const path = join(dir, 'config.toml');
  writeFileSync(path, '[other]\na = 1\n');
  expect(() => configureBus(dir, 'https://example.com')).toThrow();
  configureBus(dir, 'http://127.0.0.1:4242');
  configureBus(dir, 'http://127.0.0.1:4243');
  const file = readFileSync(path, 'utf8');
  expect(file.match(/\[mcp_servers.morse_bus\]/g)).toHaveLength(1);
  expect(file).toContain('[other]\na = 1');
  expect(file).toContain('4243');
});

it('discovers both tools, relays scoped requests and refuses expired turns locally', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'morse-bus-'));
  const token = join(dir, 'token'),
    turn = join(dir, 'turn');
  writeFileSync(token, 'test-only');
  writeFileSync(turn, JSON.stringify({ expiresAt: Date.now() + 30000 }));
  const calls: string[] = [];
  const server = createServer((req, res) => {
    calls.push(req.url ?? '');
    if (req.headers.authorization !== 'Bearer test-only' || req.url?.endsWith('/send'))
      res.statusCode = 403;
    res.end(JSON.stringify({ bots: [{ username: 'other' }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const child = spawn(process.execPath, ['-e', bridge], {
    env: {
      MORSE_BUS_URL: 'http://127.0.0.1:' + address.port,
      MORSE_BUS_TOKEN_FILE: token,
      MORSE_BUS_TURN_FILE: turn,
    },
  });
  async function call(method: string, params = {}) {
    child.stdin.write(JSON.stringify({ id: 1, method, params }) + '\n');
    const [line] = await once(child.stdout, 'data');
    return JSON.parse(line).result;
  }
  try {
    expect((await call('tools/list')).tools.map((t: { name: string }) => t.name)).toEqual([
      'bot_list',
      'bot_send',
    ]);
    expect((await call('tools/call', { name: 'bot_list' })).content[0].text).toContain('other');
    expect(
      (await call('tools/call', { name: 'bot_send', arguments: { to: 'unknown', text: 'test' } }))
        .isError,
    ).toBe(true);
    writeFileSync(turn, '{"expiresAt":0}');
    expect((await call('tools/call', { name: 'bot_list' })).isError).toBe(true);
    expect(calls).toEqual(['/internal/bot-bus/list', '/internal/bot-bus/send']);
  } finally {
    child.stdin.end();
    server.close();
  }
});
