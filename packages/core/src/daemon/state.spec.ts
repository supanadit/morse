import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isPidAlive,
  readDaemonState,
  removeDaemonState,
  writeDaemonState,
  type DaemonState,
} from './state.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'morse-daemon-state-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function sampleState(): DaemonState {
  return {
    pid: 4242,
    port: 4399,
    host: '127.0.0.1',
    url: 'http://127.0.0.1:4399',
    startedAt: '2027-01-01T00:00:00.000Z',
    logFile: '/tmp/morse/server.log',
    instance: 'abc',
    mode: 'serving',
  };
}

describe('daemon state file', () => {
  it('round-trips the record and leaves no temp file behind', () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'nested', 'server.json');
    const state = sampleState();

    expect(readDaemonState(stateFile)).toBeNull();
    writeDaemonState(stateFile, state);
    expect(readDaemonState(stateFile)).toEqual(state);
    expect(readdirSync(join(dir, 'nested'))).toEqual(['server.json']);

    removeDaemonState(stateFile);
    expect(readDaemonState(stateFile)).toBeNull();
  });

  it('treats a record written before parking existed as serving', () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'server.json');
    const { mode: _mode, ...legacy } = sampleState();
    mkdirSync(dir, { recursive: true });
    writeFileSync(stateFile, JSON.stringify(legacy), 'utf8');

    expect(readDaemonState(stateFile)?.mode).toBe('serving');
  });

  it('rejects records that cannot describe a running daemon', () => {
    const dir = makeTempDir();
    const stateFile = join(dir, 'server.json');
    writeFileSync(stateFile, JSON.stringify({ pid: 'bad' }), 'utf8');
    expect(readDaemonState(stateFile)).toBeNull();

    writeFileSync(stateFile, 'not json', 'utf8');
    expect(readDaemonState(stateFile)).toBeNull();
  });
});

describe('pid liveness', () => {
  it('accepts the current process and rejects obvious non-pids', () => {
    expect(isPidAlive(process.pid)).toBe(true);
    expect(isPidAlive(0)).toBe(false);
    expect(isPidAlive(-1)).toBe(false);
    expect(isPidAlive(Number.NaN)).toBe(false);

    const stateFile = join(makeTempDir(), 'server.json');
    writeDaemonState(stateFile, sampleState());
    expect(readFileSync(stateFile, 'utf8')).toContain('"mode": "serving"');
  });
});
