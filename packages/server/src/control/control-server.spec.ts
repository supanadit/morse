import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ControlResponse, DaemonStatus } from '@morse/protocol';
import { startControlServer, type ControlHandlers } from './control-server.js';

const tempDirs: string[] = [];

function socketPath(): string {
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\morse-control-test-${process.pid}-${Date.now()}`;
  }
  const dir = mkdtempSync(join(tmpdir(), 'morse-control-'));
  tempDirs.push(dir);
  return join(dir, 'control.sock');
}

function status(mode: DaemonStatus['mode'] = 'serving'): DaemonStatus {
  return {
    pid: 4321,
    instance: 'instance-1',
    mode,
    host: '127.0.0.1',
    port: 4399,
    url: 'http://127.0.0.1:4399',
    startedAt: '2027-01-01T00:00:00.000Z',
    sessions: { hot: 2, activeTurns: 1, externalTurns: 0, queued: 0 },
    activeSessions: [{ id: 's1', title: 'Build', engine: 'omp', phase: 'running' }],
  };
}

function makeHandlers() {
  const current: ControlResponse = { ok: true, status: status() };
  const statusSpy = vi.fn(() => current);
  const parkSpy = vi.fn(async () => ({ ok: true, status: status('parked') }));
  const resumeSpy = vi.fn(
    async (_request: { host?: string; port?: number }) => ({
      ok: true,
      status: status('serving'),
    }),
  );
  const shutdownSpy = vi.fn(async (_options?: { force?: boolean }) => ({
    ok: true,
    status: status('parked'),
  }));
  const handlers: ControlHandlers = {
    status: statusSpy,
    park: parkSpy,
    resume: resumeSpy,
    shutdown: shutdownSpy,
  };
  return { handlers, statusSpy, parkSpy, resumeSpy, shutdownSpy };
}

function send(path: string, line: string): Promise<ControlResponse> {
  return new Promise<ControlResponse>((resolve, reject) => {
    let buffer = '';
    const socket = connect(path);
    socket.setEncoding('utf8');
    socket.setTimeout(2_000, () => {
      socket.destroy();
      reject(new Error('control request timed out'));
    });
    socket.once('connect', () => socket.write(`${line}\n`));
    socket.on('data', (chunk: string) => {
      buffer += chunk;
      const lineEnd = buffer.indexOf('\n');
      if (lineEnd === -1) return;
      socket.destroy();
      resolve(JSON.parse(buffer.slice(0, lineEnd)) as ControlResponse);
    });
    socket.once('error', reject);
  });
}

const logger = { log: () => {}, error: () => {} };

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('control server', () => {
  it('dispatches every command and answers with the post-command status', async () => {
    const path = socketPath();
    const { handlers, resumeSpy, shutdownSpy } = makeHandlers();
    const server = await startControlServer({ path, handlers, logger });

    try {
      expect(await send(path, JSON.stringify({ cmd: 'status' }))).toMatchObject({
        ok: true,
        status: { mode: 'serving', pid: 4321 },
      });
      expect(await send(path, JSON.stringify({ cmd: 'park' }))).toMatchObject({
        ok: true,
        status: { mode: 'parked' },
      });
      expect(
        await send(path, JSON.stringify({ cmd: 'resume', host: '0.0.0.0', port: 3020 })),
      ).toMatchObject({ ok: true, status: { mode: 'serving' } });
      expect(resumeSpy).toHaveBeenCalledWith({ host: '0.0.0.0', port: 3020 });
      expect(
        await send(path, JSON.stringify({ cmd: 'shutdown', force: true })),
      ).toMatchObject({ ok: true });
      expect(shutdownSpy).toHaveBeenCalledWith({ force: true });
    } finally {
      await server.close();
    }
  });

  it('rejects malformed requests without dropping the socket server', async () => {
    const path = socketPath();
    const { handlers } = makeHandlers();
    const server = await startControlServer({ path, handlers, logger });

    try {
      expect(await send(path, 'not json')).toMatchObject({
        ok: false,
        code: 'bad-request',
        status: { mode: 'serving' },
      });
      expect(await send(path, JSON.stringify({ cmd: 'explode' }))).toMatchObject({
        ok: false,
        code: 'bad-request',
      });
      expect(await send(path, JSON.stringify({ cmd: 'status' }))).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });

  it('refuses a second daemon while the socket is live', async () => {
    const path = socketPath();
    const server = await startControlServer({
      path,
      handlers: makeHandlers().handlers,
      logger,
    });

    try {
      await expect(
        startControlServer({ path, handlers: makeHandlers().handlers, logger }),
      ).rejects.toThrow(/already owns/);
    } finally {
      await server.close();
    }
  });

  it.runIf(process.platform !== 'win32')(
    'keeps the control channel private to the user',
    async () => {
      const path = socketPath();
      const server = await startControlServer({
        path,
        handlers: makeHandlers().handlers,
        logger,
      });

      try {
        expect(statSync(dirname(path)).mode & 0o777).toBe(0o700);
        expect(statSync(path).mode & 0o777).toBe(0o600);
      } finally {
        await server.close();
      }
    },
  );

  it('reclaims a stale socket file left by a crashed daemon', async () => {
    const path = socketPath();
    if (process.platform !== 'win32') {
      writeFileSync(path, '', 'utf8');
    }

    const server = await startControlServer({
      path,
      handlers: makeHandlers().handlers,
      logger,
    });
    try {
      expect(await send(path, JSON.stringify({ cmd: 'status' }))).toMatchObject({ ok: true });
    } finally {
      await server.close();
    }
  });
});
