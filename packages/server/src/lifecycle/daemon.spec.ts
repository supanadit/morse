import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SessionTurn, SessionsRuntime } from '@morse/runtime';
import { DaemonLifecycle } from './daemon.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const logger = { log: () => {}, error: () => {} };

function turn(id: string, phase: SessionTurn['phase'] = 'running'): SessionTurn {
  return {
    id,
    title: 'Build the thing',
    engine: 'omp',
    cwd: '/repo',
    phase,
    queued: 0,
  };
}

async function makeHarness(turns: SessionTurn[] = []) {
  const dir = mkdtempSync(join(tmpdir(), 'morse-daemon-'));
  tempDirs.push(dir);
  const stateFile = join(dir, 'server.json');
  const server: Server = createServer((_req, res) => {
    res.end('ok');
    return undefined;
  });
  const port = await new Promise<number>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port));
  });

  const abortSpy = vi.fn(async (_sessionId: string, _options?: { force?: boolean }) => ({
    status: 'stopped',
    method: 'protocol',
    guaranteed: true,
    durationMs: 0,
  }));
  const sessions = {
    listActiveTurns: () => turns,
    hotSessionCount: turns.length,
    abortSession: abortSpy,
  } as unknown as SessionsRuntime;

  const closeSpy = vi.fn(async () => {});
  let terminated = false;
  const daemon = new DaemonLifecycle({
    app: { close: closeSpy },
    server,
    sessions,
    host: '127.0.0.1',
    port,
    instance: 'instance-1',
    startedAt: '2027-01-01T00:00:00.000Z',
    stateFile,
    logFile: join(dir, 'server.log'),
    logger,
    onTerminated: () => {
      terminated = true;
    },
  });

  // Booting through `resume` is the same path production takes.
  const started = await daemon.resume({});
  expect(started.ok).toBe(true);

  return {
    daemon,
    server,
    port,
    stateFile,
    abortSpy,
    closeSpy,
    isTerminated: () => terminated,
    url: `http://127.0.0.1:${port}/`,
  };
}

describe('DaemonLifecycle', () => {
  it('parks the listener while keeping the runtime and engines alive', async () => {
    const harness = await makeHarness([turn('s1')]);
    try {
      expect(await (await fetch(harness.url)).text()).toBe('ok');

      const parked = await harness.daemon.park();
      expect(parked).toMatchObject({
        ok: true,
        status: { mode: 'parked', sessions: { activeTurns: 1 } },
      });
      expect(harness.server.listening).toBe(false);
      await expect(fetch(harness.url)).rejects.toThrow();

      // Nothing was disposed: this is the whole point of parking.
      expect(harness.closeSpy).not.toHaveBeenCalled();
      expect(harness.daemon.snapshot().activeSessions).toEqual([
        { id: 's1', title: 'Build the thing', engine: 'omp', phase: 'running' },
      ]);
      expect(JSON.parse(readFileSync(harness.stateFile, 'utf8')).mode).toBe('parked');
    } finally {
      await harness.daemon.shutdown({ force: true });
      harness.server.close();
    }
  });

  it('re-attaches on the same port and keeps the session census', async () => {
    const harness = await makeHarness([turn('s1')]);
    try {
      await harness.daemon.park();
      const resumed = await harness.daemon.resume({});

      expect(resumed).toMatchObject({
        ok: true,
        status: { mode: 'serving', port: harness.port, sessions: { activeTurns: 1 } },
      });
      expect(await (await fetch(harness.url)).text()).toBe('ok');
      expect(JSON.parse(readFileSync(harness.stateFile, 'utf8')).mode).toBe('serving');
    } finally {
      await harness.daemon.shutdown({ force: true });
      harness.server.close();
    }
  });

  it('reports a bind failure and stays parked when the port is taken', async () => {
    const harness = await makeHarness();
    const blocker = createServer();
    const blockedPort = await new Promise<number>((resolve) => {
      blocker.listen(0, '127.0.0.1', () => resolve((blocker.address() as AddressInfo).port));
    });

    try {
      await harness.daemon.park();
      const resumed = await harness.daemon.resume({ port: blockedPort });

      expect(resumed.ok).toBe(false);
      expect(resumed.code).toBe('bind-failed');
      expect(resumed.status.mode).toBe('parked');
      expect(harness.server.listening).toBe(false);
    } finally {
      await new Promise<void>((resolve) => blocker.close(() => resolve()));
      await harness.daemon.shutdown({ force: true });
      harness.server.close();
    }
  });

  it('refuses to terminate while turns are running unless forced', async () => {
    const harness = await makeHarness([turn('s1')]);
    try {
      const refused = await harness.daemon.shutdown();

      expect(refused.ok).toBe(false);
      expect(refused.code).toBe('busy');
      expect(refused.status.activeSessions.map((session) => session.id)).toEqual(['s1']);
      expect(harness.abortSpy).not.toHaveBeenCalled();
      expect(harness.server.listening).toBe(true);
      expect(harness.closeSpy).not.toHaveBeenCalled();
    } finally {
      await harness.daemon.shutdown({ force: true });
      harness.server.close();
    }
  });

  it('cancels live turns, disposes and clears its state on a forced shutdown', async () => {
    const harness = await makeHarness([turn('s1'), turn('s2')]);
    try {
      const stopped = await harness.daemon.shutdown({ force: true });

      expect(stopped.ok).toBe(true);
      expect(harness.abortSpy).toHaveBeenCalledWith('s1', { force: true });
      expect(harness.abortSpy).toHaveBeenCalledWith('s2', { force: true });
      expect(harness.server.listening).toBe(false);
      expect(harness.closeSpy).toHaveBeenCalledTimes(1);
      expect(existsSync(harness.stateFile)).toBe(false);
      await vi.waitFor(() => expect(harness.isTerminated()).toBe(true));

      // A second shutdown is a no-op instead of a second teardown.
      expect((await harness.daemon.shutdown({ force: true })).ok).toBe(true);
      expect(harness.closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      harness.server.close();
    }
  });

  it('serializes concurrent transitions so mode always matches the listener', async () => {
    const harness = await makeHarness();
    try {
      const [parked, resumed] = await Promise.all([
        harness.daemon.park(),
        harness.daemon.resume({}),
      ]);

      expect(parked.status.mode).toBe('parked');
      expect(parked.status.port).toBe(harness.port);
      expect(resumed.status.mode).toBe('serving');
      expect(harness.daemon.mode).toBe('serving');
      expect(harness.server.listening).toBe(true);

      const [resumedAgain, parkedAgain] = await Promise.all([
        harness.daemon.resume({}),
        harness.daemon.park(),
      ]);
      expect(resumedAgain.status.mode).toBe('serving');
      expect(parkedAgain.status.mode).toBe('parked');
      expect(harness.daemon.mode).toBe('parked');
      expect(harness.server.listening).toBe(false);
    } finally {
      await harness.daemon.shutdown({ force: true });
      harness.server.close();
    }
  });

  it('never blocks termination on a turn an outside engine owns', async () => {
    const harness = await makeHarness([turn('external', 'external')]);
    try {
      const census = harness.daemon.snapshot().sessions;
      expect(census).toMatchObject({ activeTurns: 0, externalTurns: 1 });
      expect(harness.daemon.snapshot().activeSessions).toEqual([
        { id: 'external', title: 'Build the thing', engine: 'omp', phase: 'external' },
      ]);

      const stopped = await harness.daemon.shutdown();

      expect(stopped.ok).toBe(true);
      expect(harness.abortSpy).not.toHaveBeenCalled();
      expect(harness.server.listening).toBe(false);
    } finally {
      harness.server.close();
    }
  });

  it('terminates an idle daemon without cancelling anything', async () => {
    const harness = await makeHarness();
    try {
      const stopped = await harness.daemon.shutdown();

      expect(stopped.ok).toBe(true);
      expect(harness.abortSpy).not.toHaveBeenCalled();
      expect(harness.closeSpy).toHaveBeenCalledTimes(1);
    } finally {
      harness.server.close();
    }
  });
});
