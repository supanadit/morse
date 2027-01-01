import { describe, expect, it } from 'vitest';
import type { DaemonStatus } from '@morse/protocol';
import { planStop } from './commands.js';

function status(activeTurns: number, externalTurns = 0): DaemonStatus {
  return {
    pid: 4321,
    instance: 'instance-1',
    mode: 'serving',
    host: '127.0.0.1',
    port: 4399,
    url: 'http://127.0.0.1:4399',
    startedAt: '2027-01-01T00:00:00.000Z',
    sessions: { hot: activeTurns + externalTurns, activeTurns, externalTurns, queued: 0 },
    activeSessions: [],
  };
}

describe('planStop', () => {
  it('parks while this daemon owns a live turn', () => {
    expect(planStop(status(1), { all: false, force: false })).toBe('park');
    expect(planStop(status(3), { all: false, force: false })).toBe('park');
  });

  it('terminates when nothing owned would be interrupted', () => {
    expect(planStop(status(0), { all: false, force: false })).toBe('shutdown');
    expect(planStop(status(0, 2), { all: false, force: false })).toBe('shutdown');
  });

  it('terminates on an explicit --all or --force, leaving the guard to the daemon', () => {
    expect(planStop(status(1), { all: true, force: false })).toBe('shutdown');
    expect(planStop(status(1), { all: false, force: true })).toBe('shutdown');
    expect(planStop(status(1), { all: true, force: true })).toBe('shutdown');
  });
});
