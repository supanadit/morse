import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ControlResponse } from '@morse/protocol';
import { askDaemon } from './control.js';

const tempDirs: string[] = [];

function socketPath(): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\morse-cli-test-${process.pid}-${Date.now()}`;
  }
  const dir = mkdtempSync(join(tmpdir(), 'morse-cli-'));
  tempDirs.push(dir);
  return join(dir, 'control.sock');
}

function serve(
  path: string,
  reply: (line: string) => string | null,
): Promise<Server> {
  const server = createServer();
  server.on('connection', (socket) => {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const lineEnd = buffer.indexOf('\n');
      if (lineEnd === -1) return;
      const response = reply(buffer.slice(0, lineEnd));
      if (response === null) {
        socket.destroy();
        return;
      }
      socket.end(response);
    });
  });
  return new Promise<Server>((resolve) => {
    server.listen(path, () => resolve(server));
  });
}

const status = {
  pid: 4321,
  instance: 'i',
  mode: 'parked' as const,
  host: '127.0.0.1',
  port: 4399,
  url: 'http://127.0.0.1:4399',
  startedAt: '2027-01-01T00:00:00.000Z',
  sessions: { hot: 1, activeTurns: 1, externalTurns: 0, queued: 0 },
  activeSessions: [{ id: 's1', title: 'Build', engine: 'omp', phase: 'running' }],
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('CLI control client', () => {
  it('round-trips a request and returns the daemon status', async () => {
    const path = socketPath();
    const server = await serve(path, (line) => {
      expect(JSON.parse(line)).toEqual({ cmd: 'status' });
      return `${JSON.stringify({ ok: true, status } as ControlResponse)}\n`;
    });

    try {
      const reply = await askDaemon(path, { cmd: 'status' });
      expect(reply).toEqual({ ok: true, status });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns null when no daemon is listening on the socket', async () => {
    expect(await askDaemon(socketPath(), { cmd: 'status' })).toBeNull();
  });

  it('returns null when the daemon never answers', async () => {
    const path = socketPath();
    const server = await serve(path, () => null);

    try {
      expect(await askDaemon(path, { cmd: 'status' }, 50)).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('returns null on an unparsable reply instead of throwing', async () => {
    const path = socketPath();
    const server = await serve(path, () => 'not json\n');

    try {
      expect(await askDaemon(path, { cmd: 'status' })).toBeNull();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
